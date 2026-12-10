# SPEC: Location Data

**Status:** Proposed. Nothing here is built. A first location bridge is built and deployed to dev only (an Amazon Location tracker with its EventBridge copy on, `backend/lib/stacks/location-tracking-stack.ts`); it holds no positions and is replaced by this design ([DESIGN-LOCATION-DATA.md](./DESIGN-LOCATION-DATA.md) section 7).

**Coverage:** none - proposed; the proof this spec names is a deployed deny script and unit deny-tests (DESIGN-LOCATION-DATA section 6), with the e2e spec named per row once built

**Related:** [DESIGN-LOCATION-DATA.md](./DESIGN-LOCATION-DATA.md) (how) · [SPEC-CREDENTIAL-EXCHANGE.md](./SPEC-CREDENTIAL-EXCHANGE.md) (the vends it adds) · [SPEC-ACCESS-AND-CONTROLS-AUDITING.md](./SPEC-ACCESS-AND-CONTROLS-AUDITING.md) (the access log every read writes) · [DATA-INVENTORY.md](../../../overview/DATA-INVENTORY.md) section 12 · [demo/field-service/PLAN.md](../../../../demo/field-service/PLAN.md) Phase 6 (the first use)

**Site section:** Interaction layer, governance.

---

## 1. Overview

A person's precise location is kept in a store of its own, apart from the three stores every other fact lives in (tenet D7), and under rules stricter than theirs. A field technician's phone reports where the phone is while they travel to a visit they are assigned; the platform turns that into the visit's stages (on the way, ETA, arrived, left), and a person the visit names as its reader can see where the technician is now, for a stated reason, while the visit is open. The coordinates themselves never leave the location store: not into a conversation, the archive, the Aurora projection, an event bus or a log.

## 2. Business Problem

Precise location is sensitive personal data in most regimes that name it, and a platform that lets it seep into its conversation archive, analytics and event buses cannot answer where it is, who read it or whether it is gone. A deployment needs location to move a visit without inheriting that liability across every store. This feature keeps positions in one store that names who may touch it, expires them on a declared window, records every read with its reason, and erases them with the person, so the only location facts anywhere else are the stages and minutes the visit already shows.

## 3. Personas

**Field technician** ([PERSONAS.md](../../../overview/PERSONAS.md)): get to the visit without reporting progress by hand, and know exactly when they are being tracked and who looked.

| Use case | What they do |
|---|---|
| Agree to share for a visit | Read the notice, agree, press Start; the app shows that sharing is on |
| Stop sharing | Press Stop, or withdraw consent; nothing more is accepted |
| See their own data | Their export lists the positions and consents still held |

**Dispatcher** (the reader role a visit's type declares; `support` in the field-service demo): know where the technician is when a customer or a delay needs it, and only while on the clock.

| Use case | What they do |
|---|---|
| Where is the technician now | Open the visit's map with a reason while on duty; see the latest position, refreshed as each stage arrives |
| Clock out | Leave the on-duty group in the business's own tool; the next read is refused |

**Customer**: is told the stages and the ETA in the visit's conversation, and never sees a coordinate.

**Operator / privacy officer** ([PERSONAS.md](../../../overview/PERSONAS.md)): answer what is held, who read it and when it goes.

| Use case | What they do |
|---|---|
| Who read a position | The access log lists each read: reader, subject, visit, reason, time |
| Erase a person | Offboarding removes their positions, sites bound to them and consents |
| Prove isolation | The deny script shows every other principal refused on the store |

## 4. Functional Requirements and Acceptance Criteria

| # | Requirement | Priority | Status | Proof |
|---|---|---|---|---|
| FR1 | Positions, the sites they are measured against, and consents are stored only in the location store: its own stack, table and KMS key. No other store holds a coordinate: not a conversation, the archive, the Aurora projection, an event bus, a metric or a log | Table stakes | NOT BUILT | Unit test: no other stack names the table or key; deny script |
| FR2 | Only the location store's own roles reach it, by two layers: IAM grants them alone, and the table's resource policy denies every data action to every other principal, an account administrator's ordinary roles included. The key's policy allows its use to those roles alone. Changing either policy is denied to all but the deployment's CloudFormation role | Differentiator | NOT BUILT | Unit deny-test on the synthesized policies; deployed deny script |
| FR3 | A person reports only themselves: the ingest route takes the person from the caller's vended session, never the request body, and only a position session of the declared classification may call it | Table stakes | NOT BUILT | Unit deny-test: a body naming another person is stored as the caller; another classification's session refused |
| FR4 | A position is accepted only while the person is bound to an open assignment and has consented for it; otherwise it is refused and nothing is stored | Table stakes | NOT BUILT | Unit deny-test |
| FR5 | Consent is recorded in the store, with the notice version and time, before the first position is accepted; a withdrawal takes effect on the next request | Table stakes | NOT BUILT | Unit test; e2e named when built |
| FR6 | Every row expires after the deployment's declared `retentionDays` (1 to 30, required); a read never returns a row past its expiry, before or after the deletion that follows it; the table keeps no point-in-time recovery, no stream and is excluded from backup plans | Table stakes | NOT BUILT | Unit test on the table and on the read |
| FR7 | Offboarding erases the person's positions, bindings and consents through the store's eraser, counted in the `offboarding` event | Table stakes | NOT BUILT | Unit test; offboarding inventory |
| FR8 | A person's export includes their own positions and consents still held, through the store's exporter | Table stakes | NOT BUILT | Unit test; export inventory |
| FR9 | A read is made only with temporary credentials issued after a gate: a stated reason, the declared reader role on an open visit's conversation, and membership of the declared on-duty group read live from the person's directory at that moment, never from their token. The credential lasts 15 minutes and reaches the read route for that one conversation alone. Anyone else, a closed visit, an off-duty reader and any position but the latest are refused | Differentiator | NOT BUILT | Unit deny-test: non-reader, customer, closed visit, off duty, no reason, history |
| FR9a | Access ends with the shift: every read re-checks the on-duty group live, so a reader who clocks out is refused at their next read, whatever their credential's remaining life | Differentiator | NOT BUILT | Unit deny-test: on duty at vend, off duty at read, refused |
| FR10 | Every gate decision and every read writes an access-log record: reader, subject, visit, reason, outcome, time, and never the coordinate. A refusal is recorded too | Table stakes | NOT BUILT | Unit test |
| FR11 | The map refreshes when the visit's stage messages arrive, never on a timer (tenet D6) | Table stakes | NOT BUILT | Unit test on the client |
| FR12 | The visit's stage events carry the visit's id and ETA minutes, never a coordinate | Table stakes | Built | `a-phone-reports-only-its-own-position-and-moves-its-visit.test.ts` |
| FR13 | No coordinate is written to a log; the ingest, reader and bridge functions log outcomes only | Table stakes | NOT BUILT | Unit test refusing a coordinate in any log call |
| FR14 | The ETA is computed by Amazon Location route calculation, the one processor a coordinate is sent to outside the store, and nothing it returns is stored but the minutes | Enabler | Built (first bridge) | Unit test on the bridge |

## 5. Non-Goals - Out of Scope

| Item | Where it is covered |
|---|---|
| Replaying a technician's route, or reading history, for a dispute | Not specified. The retention window keeps history for one; reading it needs its own reason-required design |
| The customer seeing the technician on a map | Not planned: the customer sees stages and the ETA |
| Background location (tracking with the app closed) | Not planned: the app tracks only in the foreground service the technician starts |
| Geofence collections, or Amazon Location trackers | Replaced by the store (DESIGN-LOCATION-DATA section 7) |
| Analytics over positions | Not planned: no position reaches an analytics store (FR1) |
| Shifts, clock-in and clock-out | The business's own workforce tool. The platform reads the on-duty group from the identity provider and keeps no shift record ([SPEC-CONVERSATION-TYPES](../conversation/SPEC-CONVERSATION-TYPES.md) non-goal: reimplementing a vendor's routing or assignment) |

## 6. User Experience Description and Mocks

**Technician (phone).** Before the first Start on a visit, the app shows the notice: what is collected (the phone's position while sharing is on), why (to tell the customer the visit's progress and let the visit's dispatcher see where they are), who may see it (the dispatcher, with a stated reason; never the customer), and how long it is kept (the deployment's window). Agree records consent; Start begins sharing; a persistent notification says sharing is on. Stop or Withdraw ends it.

**Dispatcher (chat app).** In an open visit's conversation, a reader sees **Where is the technician?**. It asks for a reason; off duty, it says so and issues nothing. On duty, it shows a map with the latest position, its time and its accuracy. The map refreshes when the next stage message arrives in the conversation. It closes when the visit ends, when the 15-minute credential runs out (a new reason opens it again), or at the first read after the reader clocks out.

```
+------------------------------------------------+
| Edge Gateway service           [Where is ...?] |
|  ...                                           |
|  Your technician is on the way. ETA 25 min.    |
+------------------------------------------------+
| Reason: [customer asked for an update      ]   |
|                                   [Show map]   |
+------------------------------------------------+
| [ map: one marker ]   Updated 10:42, +/- 12 m  |
+------------------------------------------------+
```

## 7. Related Documents

- [DESIGN-LOCATION-DATA.md](./DESIGN-LOCATION-DATA.md): the store, its policies, the routes and the proof.
- [DATA-INVENTORY.md](../../../overview/DATA-INVENTORY.md) section 12: the store's rows in the inventory.
