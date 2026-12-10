# Portable assistants: review, approve, implement

The premium classification starts with one assistant, Advisor. The demo manages Advisor, then adds a second assistant to the same classification, Ops, which reads this deployment's own Amazon CloudWatch metrics and alarms. Adding Ops is a deploy that someone reviews and approves; after that the two answer in one conversation, each as itself, and an AWS alarm opens an incident from the conversation of the team that owns the failing service, in a conversation of its own owned by whoever is on call for that service.

The walkthrough is [WALKTHROUGH.md](WALKTHROUGH.md). This client edition runs the incident in AgentEchelon's own apps. The [integrated edition](integrated/README.md) runs the same process, for the same service team, across the apps employees already use: Slack, Zoom and PagerDuty. Teams act from the tools they already use, a workflow spans teams as one process, each person gets only the access a task needs (a button press, or an assistant on the model that task needs), and one shared set of context and analytics stays in the deployment's own AWS account.

## What is here

| File | What it is |
|---|---|
| `service-team.ts` | The team that owns the failing service (`SERVICE_TEAM`): its standing conversation and its incident conversation, declared as this deployment's conversation types, and the membership groups they take their people from. Both editions run on it |
| `ops-assistant-manifest.ts` | The Ops assistant's definition, imported when its role is added: its welcomes, the service team's incident workflows and the Incident response process |
| `ops-workflows.ts` | The welcomes Advisor gains once Ops exists, one for each of the service team's conversations |
| `welcomes.ts` | What Advisor and Ops each say when they join the service team's incident conversation or its standing conversation |
| `templates/` | Message and report templates the walkthrough publishes during the demo |

Ops's persona, kinds of request and boundary are part of the company, in [`../stratum-company/`](../stratum-company/README.md).

## The service team owns the incident

The incident belongs to the team that owns the failing service, not to a central operations team. The demo's service is Checkout, owned by the Checkout team, and the demo declares that team's conversations at `premium`:

| Declared | What it is |
|---|---|
| `checkout-team` | The team's standing conversation, named Checkout Team, where the alarm is attached and an incident is triaged. Its people are the `checkout` group, led by its on-call |
| `checkout-incident` | An incident's own conversation, opened by the triage for the team's on-call, with Ops beside Advisor. It is a thread of the team's conversation |
| `checkout`, `checkout-on-call` | The membership groups the two conversations take their people and their on-call from, each requiring `premium`. They grant nothing |

Ops's workflows are the platform's shipped incident workflows (`incident-triage`, `ops-room`, `customer-messaging`), each run on the team's two types and led by the team's on-call (`forTheServiceTeam`, `service-team.ts`). The account team's customer messaging is the platform's `customer-messaging` conversation, with its own groups (`account-management`, `account-team-lead`).

**Decisions this demo takes:**

- **The platform's own types stay as they are.** The platform ships `ops` and `ops-team`, with the `ops`, `ops-on-call` and `ops-secondary` groups, and its own `incident-watch` and `incident-updated` workflows run on `ops`. The demo changes none of them: it declares its service team's types beside them, and no workflow on either assistant's version runs on a platform ops type.
- **Each edition signs its cast in one way.** A company's people sign in one way, so this edition's cast is in the deployment's own pool, the quickest to set up, and every type above admits that pool alone (`admitsIssuers: ['deployment']`). The integrated edition's cast signs in through Okta, into its own types and groups (`integrated-checkout-team`, `okta-checkout` and the rest, [integrated/README.md](integrated/README.md)), which share no name with these. A group is read from every issuer that holds groups, so a shared group would put both casts in it and give the one-holder on-call two holders. Both editions' types are deployed side by side, so switching editions stays an Ops version change, never a deploy. The incident type still declares what a connector reaches it through (a PagerDuty incident key its opening records, a Zoom call's relayed lines), each inert where no such connector is declared, and the triage's `open` step records the key of the connector fact that started it (`watches: 'fact'`); a run an alarm started records nothing.
- **No secondary on-call.** The service team's conversations hold one on-call role, as the integrated edition's do. The on-call and the incident's lead host its meetings.
- **The team's group is ticked on camera.** Nobody in the cast is in `checkout` until the presenter ticks it in the console. Jordan Reyes is in `checkout-on-call` from the start, the stand-in for who is on call.
- **No reopen workflow.** Ops's version declares no `task-reopened` workflow, so reopening a resolved incident starts no run. The integrated edition declares its own.

## Setup

To run only the incident response, follow "Presenting it" at the top of [WALKTHROUGH.md](WALKTHROUGH.md). The full walkthrough starts from this setup. Every command runs from `backend/` in a Bash shell:

```bash
cd backend
export AWS_PROFILE=<your-profile>
```

**1. Declare the service team.** This prints your `deploy.config.json` with the service team's two conversation types and its two membership groups composed in, every other key kept as it is. Composition only adds: two declarations of one thing that differ are refused, naming it. Put the printed file in place of your own.

```bash
npm run demo:team-room -- config --onto=deploy.config.json
```

**2. Deploy without Ops declared**: `profiles` in `deploy.config.json` absent or `["basic", "standard", "premium"]`. Ops's version runs on the service team's types, so a deployment that does not declare them refuses its import.

```bash
npm run deploy
```

**The order matters on a deployment that already runs Ops.** Its Ops version may still run on the platform's `ops` types. Deploy with the service team declared (steps 1 and 2) first, and only then import this edition's version over it. The import is refused until the types are declared, naming each one it lacks:

```bash
npm run ops-assistant -- import --edition client
```

Then put Advisor's welcomes for the team's conversations on its version, which also takes its welcomes for the platform's `ops` conversations off:

```bash
npm run ops-workflows -- add
```

**3. Seed the company.**

```bash
npm run validate -- --only=seed
```

**4. Create the demo's people.** Their passwords are generated and stored in the `agent-interface/demo-credentials` secret, never in a file. The cast includes the on-call lead, the only member of `checkout-on-call`, who owns each incident, and the account team's lead.

```bash
npm run provision-test-users -- --cast ops-demo
```

**5. Publish Advisor's two message templates.**

```bash
npm run template -- put premium ../demo/portable-assistants/templates/advisor-incident-alarm-changed.md --assistant advisor --activate
```

```bash
npm run template -- put premium ../demo/portable-assistants/templates/advisor-invitation-sent.md --assistant advisor --activate
```

**6. Create the demo alarm the scenes set by hand.** Any CloudWatch alarm works; this one watches a metric nothing writes, so it changes only when you set it.

```bash
aws cloudwatch put-metric-alarm --alarm-name <your demo alarm name> --namespace Demo --metric-name Probe --statistic Sum --period 60 --evaluation-periods 1 --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold --treat-missing-data ignore
```

**7. Create the outage alarm**, for an incident driven by real data: a healthy baseline for the past three hours in `AgentEchelon/Demo`, and `Customer-API-availability` on the success rate (under 90% for 2 of 2 minutes), named for the service it watches and described by what that service does for its users. Attach its ARN to `incident-triage` as in 3.2, or step 7 of "Presenting it" in the walkthrough.

```bash
npm run demo:outage -- setup
```

During the walkthrough, these drive the outage, read it and restore it:

```bash
npm run demo:outage -- outage --recover-on-call
```

```bash
npm run demo:outage -- status
```

```bash
npm run demo:outage -- reset
```

The walkthrough adds Ops itself in 2.3, whose version carries the service team's incident workflows, and then puts Advisor's welcomes for those conversations on Advisor:

```bash
npm run add-assistant-role -- ops-premium
```

```bash
npm run ops-workflows -- add
```

### The service team's conversation

Before scene 3.2, open the Checkout team's standing conversation once. It is one conversation per classification with a fixed id, led by the `checkout-on-call` group's one member. This removes its assistants if it stands and has its creator complete it, so each assistant's welcome is said again:

```bash
npm run demo:team-room
```

Its channel ARN is always `<app instance ARN>/channel/team-checkout-team-premium`. Attaching an alarm to `incident-triage` in scene 3.2 opens or completes the same conversation.

### The fan-out first look

Ops's version declares the fan-out. Its `delegation` block on `incident_first_look`, the intent the incident's **First look** step asks Ops for, runs two read-only investigations at once on `haiku`, a model Ops's own version already answers on: the deployment's telemetry for the alarm's service (`read_deployment_health`), and the runbook and known issues for that service (`load_company_context`). The block is `opsDelegation` in [`ops-assistant-manifest.ts`](ops-assistant-manifest.ts), and both editions' versions carry it. The first look's read requires the fan-out: the platform's `incident_first_look` machine declares `requiresTool: ['delegate_subtasks']` on `reading_health`, so the task rests on its findings only once the investigations were dispatched and their one answer is posted, and the intent's instructions say every read delegates, the first look and any later read. A read answered without the fan-out (a private exchange cannot fan out) leaves the task in `reading_health` and says the step is not done. Validate and activate refuse a version that runs `incident_first_look` without declaring its `delegation`. `backend/test/demo/the-first-look-requires-its-fan-out.test.ts` checks both editions. Each investigation returns a summary and, where a change is called for, a typed proposal a person confirms on a card; no investigation posts or changes anything. `backend/test/demo/the-ops-first-look-fans-out-within-its-assistant.test.ts` checks that activation accepts the block and refuses it once it names a tool or a model the version does not hold.

The runtime ships in every classification's stack (the `FanOut` table, the coordinator and its recovery, deployed with `Assistants-premium`) and stays idle until an active version declares a block ([DESIGN-MULTI-AGENT-STRANDS-RUNTIME](../../docs/specs/interaction/assistants/DESIGN-MULTI-AGENT-STRANDS-RUNTIME.md), sections 6.5 and 11.1). **The order matters when the platform's machine starts to require the fan-out.** The machine is in the code `Assistants-premium` runs, and the block is in Ops's active version, so a deploy and an import are two steps, and between them a first look can run on the new machine under a version without the block. Where Ops's active version already declares the block, there is nothing between them. Otherwise:

1. **Import first, where the deployed stack already runs the fan-out runtime** (it validates and activates a `delegation` block, as every deployment since the fan-out first look does). Import the shipped version over the active one, then deploy. Nothing is held: the old machine does not require the fan-out, and the new one finds the block active. An active version from before the block differs on `delegation` and `intentPack`, so the import asks for `--replace`:

   ```bash
   npm run ops-assistant -- import --edition client --replace
   ```

   The integrated edition imports with `--edition integrated --replace`.

2. **Deploy, then import at once, where it does not.** Deploy `Assistants-premium` (and `AdminServices`, whose rule posts the notice below), then run the same import.

What a first look does in that window: the task opens on `reading_health` as before, and the turn that works it is offered no delegate tool, because the active version declares no `delegation` for `incident_first_look`. Its answer is posted, the task stays in `reading_health`, and the answer ends with the `stepRequirementUnconfigured` line, which says the step waits on the assistant's setup rather than asking the person to ask again. The operators are told once per version in the admin notifications conversation (`required-fan-out-undeclared`, an operational notice), naming the version and the fix: import or activate a version that declares the block. Once the import lands, the next read asked for in the conversation runs the two investigations and the task moves on to its findings. A rollback to a version without the block (`npm run assistant -- rollback ops-premium --version <n>`) does the same: the first look's read still requires the fan-out, so each first look is held in `reading_health` and says why, and the operators are told. **NOT RUN:** no deployment has run a fanned-out first look yet.

## Reset

Return the classification to Advisor alone:

```bash
npm run ops-workflows -- remove
```

```bash
npm run add-assistant-role -- --remove
```

Retire assistants created in the console and delete the cast's conversations from the run (without `--apply`, it lists what it would change):

```bash
npm run reset-demo -- --since=<the time you started> --apply
```

Write healthy data until the outage alarm is `OK` again:

```bash
npm run demo:outage -- reset
```

Every change to an assistant is a version, and this returns to any earlier one:

```bash
npm run assistant -- rollback <assistant> --version <n>
```
