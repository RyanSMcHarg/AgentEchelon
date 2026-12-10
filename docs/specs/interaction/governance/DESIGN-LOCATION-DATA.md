# DESIGN: Location Data

**Status:** Proposed. Nothing here is built; section 7 lists what replaces the first bridge, which is deployed to dev only and holds no positions.

**Coverage:** none - proposed; the proof is the unit deny-tests and the deployed deny script in section 6

**Related:** [SPEC-LOCATION-DATA.md](./SPEC-LOCATION-DATA.md) (what and why) · [DESIGN-PERSON-ROUTE-AUTHORIZATION.md](./DESIGN-PERSON-ROUTE-AUTHORIZATION.md) (the second layer each route declares) · [052-the-console-is-four-surfaces-and-one-of-them-is-privileged.md](../../../design/decisions/052-the-console-is-four-surfaces-and-one-of-them-is-privileged.md) (the reason-required vend the read reuses) · [DATA-INVENTORY.md](../../../overview/DATA-INVENTORY.md) section 12

**Site section:** Interaction layer, governance.

---

## Problem

Field-service and delivery workflows benefit from live arrival updates, yet letting raw GPS coordinates flow into conversation messages, archives, analytics projections, or event buses turns sensitive personal data into an unmanageable compliance liability. A governed platform must support location-driven workflow stages without leaking coordinates into general-purpose stores or leaving orphaned records after a person is erased. This design isolates coordinates in a dedicated, tightly scoped, auto-expiring store with audited reads and emits only coarse trip stages to the rest of the platform.

The location store is a fourth store beside the three tenet D7 names, and the only one a coordinate may enter. Everything else the platform knows about a trip is a stage or a number of minutes, derived inside the store's own functions and put on the deployment's own bus.

## 1. Architecture

```mermaid
flowchart LR
  subgraph Phone["Technician's phone"]
    APP["Field app<br/>consent, Start, Stop"]
  end
  subgraph Identity["Identity stack"]
    EX["Credential exchange<br/>position and location-read vends"]
    AL["AccessLog"]
  end
  subgraph Store["LocationTracking stack: the location store"]
    API["Location API<br/>IAM-authorized routes"]
    ING["Ingest<br/>role: location-ingest"]
    RD["Reader<br/>role: location-reader"]
    ER["Eraser and exporter<br/>role: location-eraser"]
    T[("Location table<br/>own KMS key, resource policy,<br/>TTL, no PITR, no stream")]
  end
  RC["Amazon Location<br/>route calculation"]
  BUS["Own service bus<br/>stages and minutes only"]
  OFF["Offboarding and export"]
  APP -->|"1 exchange: position"| EX
  APP -->|"2 POST /positions, SigV4"| API
  API --> ING
  ING -->|"put, conditional"| T
  ING -->|"route, coordinates processed"| RC
  ING -->|"visit.eta and stages, no coordinate"| BUS
  BUS -->|"visit.assigned, visit.completed"| ING
  RD -->|"latest only, unexpired"| T
  RD -->|"read record"| AL
  OFF -->|"invoke by name"| ER
  ER --> T
```

The store is one stack, stood up only where `locationTracking` is declared. A dispatcher reaches it only through `<prefix>-location-read`, a role the credential exchange alone may assume, after the gate in section 4.3. Three function roles exist, each named by prefix so other stacks can invoke it without a reference: `<prefix>-location-ingest`, `<prefix>-location-reader` and `<prefix>-location-eraser`. No other principal is named in the table's resource policy or the key's policy.

## 2. The table

One table, `<prefix>-location`, encrypted with the store's own customer-managed key (`alias/<prefix>-location`, rotation on). Point-in-time recovery is off, no stream is enabled, deletion protection is on, and it is tagged out of every backup plan, so no copy outlives the window.

| Item | Key | Holds | Expires |
|---|---|---|---|
| Binding | `bind#<personId>` | the visit id, the site's coordinates, the mapping's phase and last ETA, version | at `visit.completed`, departure, or `retentionDays` |
| Visit holder | `visit#<visitId>` | the bound person id | with the binding |
| Consent | `consent#<personId>#<visitId>` | the notice version, agreed or withdrawn, time | `retentionDays` after the visit ends |
| Position | `pos#<personId>`, sort `<sampleTime>` | latitude, longitude, accuracy, visit id | `retentionDays` after it was taken |

`expiresAt` is the TTL attribute. DynamoDB deletes an expired row within days, not at the second, so every read filters `expiresAt > now`: a row past its window is never served, whether or not it is gone yet. `retentionDays` is required and bounded 1 to 30; synth refuses a declaration without it.

## 3. Access, by principal

| Principal | IAM allows | The table's resource policy | The key |
|---|---|---|---|
| `location-ingest` | Put, Update, Get, Query on its keys; `events:PutEvents` on the own bus for the declared source; `geo:CalculateRoute` on the calculator | allowed | use, through DynamoDB only |
| `location-reader` | Query on `pos#*`, Get on `bind#*` and `visit#*` (the handler reads the latest unexpired row alone) | allowed | use, through DynamoDB only |
| `location-eraser` | Query and Delete on every key family | allowed | use, through DynamoDB only |
| `location-read` (a dispatcher's 15-minute session, assumed only by the credential exchange) | `execute-api:Invoke` on `GET /current/<conversationId>` only, the id pinned by the session policy | not named: it reaches the table only through the reader | none |
| Deployment's CloudFormation role | table and policy management | allowed: `PutResourcePolicy`, `DeleteResourcePolicy`, `UpdateTable` | key management only |
| Every other principal, an administrator's ordinary roles included | whatever their own policy says | **denied** every data and policy action (`ArnNotEquals aws:PrincipalArn`) | **no use** |

The resource policy's deny names the CloudFormation execution role through `Fn::Sub`, the lesson of the service bus's exemption: a template string compared literally never matches (`deployExecutionRoleArn`). Whether DynamoDB also refuses a principal the key's policy does not name, apart from the table's policy, is checked by the deny script before the key is counted as a layer. The account's root user and the key's administrators can still change a policy; that is recorded in CloudTrail and is the one path this design does not close.

## 4. Flows

### 4.1 Reporting a position

```mermaid
sequenceDiagram
  participant P as Phone
  participant X as Credential exchange
  participant I as Ingest
  participant T as Location table
  participant R as Route calculation
  participant B as Own bus
  P->>X: capabilities [position], ID token
  X-->>P: session on field role, session policy: Invoke POST /positions only
  P->>I: POST /positions (SigV4), fixes [lat, lon, time, accuracy]
  I->>I: person from caller ARN (chime-<personId>), never the body
  I->>T: Get bind#<person>, consent#<person>#<visit>
  alt no open binding, or no consent
    I-->>P: 403 NOT_TRACKING, nothing stored
  else bound and consented
    I->>T: Put pos#<person> rows (expiresAt = now + retentionDays)
    I->>R: route from latest fix to the site (at most once a minute)
    I->>T: Update bind# phase, ETA, version (conditional)
    I->>B: visit.travel_started / visit.eta / visit.arrived / visit.departed
    I-->>P: 200 accepted
  end
```

A position session reaches nothing but `execute-api:Invoke` on `POST /positions` of this API: its vend role's statement is that one route, inside the role's permissions boundary, and the exchange's session policy names it again. The person is the session's own (D1); there is no device id to forge.

### 4.2 Consent

`POST /consent` with `{ visitId, notice, agreed }` writes `consent#<person>#<visit>` before Start; the app shows the notice text whose version it sends. Withdrawal writes `agreed: false`, and the next position is refused (FR5).

### 4.3 The dispatcher's read: temporary credentials after a gate

```mermaid
sequenceDiagram
  participant D as Dispatcher (chat app)
  participant X as Credential exchange
  participant G as Directory (identity provider)
  participant Rd as Reader
  participant T as Location table
  participant A as AccessLog
  D->>X: capabilities [location-read], conversation, reason
  X->>X: gate 1, a reason is given
  X->>X: gate 2, the caller holds the reader role on the conversation, and the visit is open
  X->>G: gate 3, groupsFor(caller), read live
  alt any gate fails
    X->>A: refusal record, naming the gate
    X-->>D: 403 NO_REASON, NOT_A_READER, VISIT_CLOSED or OFF_DUTY, nothing issued
  else all pass
    X->>A: vend record, reason and conversation
    X-->>D: 15-minute credentials on location-read, Invoke GET /current/conversation only
  end
  D->>Rd: GET /current/conversation (SigV4)
  Rd->>G: on duty now? (live)
  Rd->>Rd: reader role held, visit open
  alt off duty or either fails
    Rd->>A: refusal record
    Rd-->>D: 403, no read
  else all hold
    Rd->>T: Get bind# of the assignee, then Query pos#, latest, unexpired
    Rd->>A: read record, reader, subject, visit, reason (no coordinate)
    Rd-->>D: lat, lon, at, accuracyM
  end
```

**Temporary credentials only after the gate.** No standing grant reaches a position: a dispatcher's sign-in session holds nothing on the location API, and `<prefix>-location-read` trusts the credential exchange's role alone, with `person` and `conversation` session tags. The exchange issues its session for 900 seconds, the shortest STS allows, and its session policy names the one route for the one conversation. A refusal at any gate issues nothing and is recorded with the gate that refused it.

**On the clock is the identity provider's fact.** The declaration names the on-duty group (`readers.onDutyGroup`, `support-on-duty` in the demo). The business's workforce tool keeps that group current; the platform keeps no shift record. Both the exchange and the reader read it live through `groupsFor` (`membership-source.ts`), never from the token, whose groups can be an hour old. A directory that cannot be read refuses: unknown is off duty.

**Clocking out ends access at the next read.** The reader repeats the on-duty, role and open-visit checks on every call, so a credential issued at 16:59 to a shift that ends at 17:00 reads nothing after 17:00. The credential's own life bounds what the gate cannot see, a reader removed from the role between reads, to 15 minutes.

Only the latest unexpired position is returned; the route has no history parameter. The chat app re-reads when a stage message arrives in the conversation, within the same session; it never polls (D6).

### 4.4 Erasure and export

Offboarding invokes `<prefix>-location-eraser` by name with the person id; it deletes every `bind#`, `visit#` that names them, `consent#` and `pos#` row, and returns the count (`positionHistory` in `OFFBOARDED_STORES`). The export invokes the same function's read entry for the person's own consents and positions, filtered to unexpired rows.

## 5. The declaration

```json
"locationTracking": {
  "classification": "field",
  "bus": "service", "source": "ae.service",
  "assignment": { "detailType": "visit.assigned", "subject": "visitId", "person": "assignee", "siteLat": "siteLat", "siteLon": "siteLon" },
  "ends": ["visit.completed"],
  "stages": { "started": "visit.travel_started", "eta": "visit.eta", "arrived": "visit.arrived", "departed": "visit.departed" },
  "retentionDays": 7,
  "readers": { "conversationType": "service-visit", "roles": ["support"], "onDutyGroup": "support-on-duty" }
}
```

`retentionDays` is required (1 to 30). `readers` is optional; without it no read route, role or vend exists. With it, `onDutyGroup` is required, and synth refuses a reader role the conversation type does not declare.

## 6. Proof

| Claim | Unit deny-test (synth or handler) | Deployed deny script |
|---|---|---|
| Only the three roles reach the table | the resource policy denies every other principal; no other stack names the table, key or roles | an administrator role's `GetItem` and `Query` refused |
| A policy change is the deployment's alone | `PutResourcePolicy` denied to all but the CloudFormation role, named through `Fn::Sub` | an administrator's `PutResourcePolicy` refused |
| A person reports only themselves | a body naming another person is stored as the caller; another classification's session refused | a `standard` session's POST refused |
| Nothing stored without an open binding and consent | 403 and no write | |
| A read needs the gate: reason, role, open visit, on duty | each gate's refusal issues nothing and is recorded; no history parameter | a non-reader's vend refused; an off-duty reader's vend refused |
| Clocking out ends access | on duty at vend, off duty at read: refused | remove a reader from the on-duty group, then read with the live credential: refused |
| Only the exchange issues a read session | `location-read` trusts the exchange's role alone; its session is 900 seconds and names one conversation's route | assuming `location-read` directly refused |
| No coordinate leaves | stage Detail keys; no `console` call carries a coordinate; no archive, metric or log field named for one | |
| Expired is never served | a row past `expiresAt` is filtered | |

## 7. What replaces the first bridge

| Built (dev only, holds no positions) | Becomes |
|---|---|
| Amazon Location tracker with EventBridge on: every raw position copied onto the default bus | removed; the phone posts to the ingest route |
| `geo:BatchUpdateDevicePosition` on the `field` vend role, device id pinned to the person tag | `execute-api:Invoke` on `POST /positions` only |
| The bridge reading `aws.geo` events | the ingest function, called by the phone |
| The bindings table under an AWS-owned key | the location table, own key and resource policy |
| Offboarding's `BatchDeleteDevicePositionHistory` and direct table delete | an invoke of the store's eraser |
| The Android app signing for `tracking.geo` | the app signing for the location API, with consent before Start |

The mapping (`location-stages.ts`), the declaration's parser, the stage events, the bridge's binding logic and the route calculator carry over unchanged.
