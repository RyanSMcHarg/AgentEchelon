# DESIGN: Meeting requests - a visitor asks for time with a named person, who accepts or declines

**Status:** Accepted (owner, 2026-12-05): every decision below as proposed.

**Coverage:** none - no end-to-end spec drives a meeting request yet; it waits for the first deployment that declares `meetingRequests`. What proves it until then: sections 1 and 2 are built (2026-12-05), unproven against a deployment: the owner's grant (`backend/test/lib/a-calendar-grant-asks-free-busy-alone.test.ts`), and the scheduler, its tools and its notice (`backend/test/lib/a-meeting-request-reads-free-starts-from-one-grant.test.ts`). Section 3's console action is built: the console's Requests tab under Meetings and its routes (`backend/test/a-meeting-request-is-answered-by-a-person-at-the-revision-shown.test.ts`, `frontend/packages/admin/src/components/admin/MeetingRequests.test.tsx`). The answer in the customer's conversation and the meeting opened at its time are built (`backend/test/lib/an-answered-meeting-request-is-said-and-opened-from-its-record.test.ts`), and so is the calendar invitation both sides are emailed (`backend/test/lib/an-accepted-meeting-is-on-both-calendars.test.ts`).

**Related:** [DESIGN-EVENT-TARGETS.md](../conversation/DESIGN-EVENT-TARGETS.md) section 13 - admin notices as workflows, which carry the request to the person who answers it. [SPEC-CONNECTORS.md](../../communication/SPEC-CONNECTORS.md) - a connector acting for a person (K3), whose sealed grant this reads. [SPEC-ASSISTANT-MEETINGS.md](SPEC-ASSISTANT-MEETINGS.md) - the meetings a conversation holds. [SPEC-CONFIGURABLE-INTENT-PACK.md](SPEC-CONFIGURABLE-INTENT-PACK.md) - the task machine an intent runs.

**Site section:** Interaction layer.

---

## The problem

A deployment that fronts one person (a consultant, a small practice, a recruiter's contact) wants its assistant to book time with them. A customer asks for a call; the assistant offers times the person is free, the customer picks one, and the person accepts or declines it. Today the assistant can only say to send an email.

Three things make this more than a tool:

- **The calendar is one person's, and the turn is another's.** The customer's turn reads the owner's availability. Every grant in the platform today acts for the person whose turn it is (tenet D1).
- **A meeting has no time in AE.** A conversation's meeting starts when someone starts it; nothing books one for later.
- **The answer comes later, from someone else.** The owner accepts or declines in their own time, and the customer hears about it in their conversation.

## The flow

1. The customer's intent runs a task machine (collecting, offering, confirming, awaiting the owner, scheduled or declined), which the deployment declares on the intent pack. The platform supplies only the two tools and the answer.
2. **Offering:** `read_owner_availability` returns free starts, never events.
3. **Confirming:** `request_meeting` records the request on the task and puts a `meeting.requested` notice event on the admin notice bus (section 13). The admin workflow posts it into the admin notifications conversation, with Accept and Decline.
4. **The owner answers** from the console or the notice. Accept re-reads availability (the time may have gone), books the meeting and tells the customer's conversation; Decline tells it with no time. The task advances to `scheduled` or `declined` from that answer, an event, never a poll (tenet D6).

## 1. Reading availability: free starts, from a reader that holds one grant

**The owner links their calendar as themselves**, through the existing person grant route (`POST /connectors/{connectorId}/grant`, K3) for a `google-calendar` connector. The tokens are sealed with the connectors' KMS key under the owner's person id as encryption context, as every grant is.

**One function reads it, and only it.** The meeting scheduler (`backend/lambda/src/meeting-scheduler.ts`, in the `MeetingRequests` stack) is a function of its own:

- its role decrypts with `kms:EncryptionContext:personId` equal to the **declared owner's** person id and nothing else, and reads only that one grant row (a `dynamodb:LeadingKeys` condition on the owner's key), so a bug in the tool cannot read another person's grant;
- it calls Google's `freeBusy` endpoint alone, and returns busy intervals' start and end, never a title, attendee or location;
- the turn processors may invoke it unqualified, which serves `availability` and `request` alone; its `console` alias, granted to the console route alone, serves `list` and `answer` (`backend/lambda/src/lib/meeting-scheduler.ts`). An availability read carries the window and length and no customer identity. The tools are offered only on a person's own turn whose version lists them by name.

The tool turns busy intervals into free starts: the deployment's working hours and time zone, 15-minute boundaries, a horizon (proposed: two months), and the length asked for. The model sees free starts and nothing about why a time is busy.

**The owner is declared, not chosen.** The deployment names the person whose calendar is read (`meetingRequests.owner`, a person id) in its configuration. A turn cannot name another, and a deployment that declares none stands up no reader and offers no tool (tenet D10).

## 2. The request, carried as an admin notice

`request_meeting` takes the start, the length and the purpose in the customer's words (bounded plain text). It:

- refuses a start that is not one of the free starts on a fresh read, so the model cannot book a busy time by naming it;
- records the request in the scheduler's own table with a request id, the person and the conversation the processor names (never ones the model writes);
- puts `meeting-requested` on the admin notice bus, carrying the request id, the start in the owner's time zone, the length and the console link, never the customer's words or contact details: the purpose is read in the console;
- allows one open request per person; a second asks them to wait for the first.

The shipped template for `meeting-requested` posts the notice with a link to the request in the console, where it is accepted or declined, as `registration-awaiting-approval` links its registration (section 13.11).

## 3. The answer, and the meeting at a time

Accept and Decline are console actions under a new admin action, `answer-meeting-requests`, IAM-authorized and audited as approving a registration is (`approve-registrations`, [GUEST-ISSUER](../../../guides/admin/GUEST-ISSUER.md)). Each is idempotent on the request id.

**Accept:**

- re-reads availability; a time that is no longer free answers the owner with that and changes nothing;
- records the answer on the request and hands its id, and nothing else, to the router of the customer's classification (`aeMeetingAnswer`), which reads the request back from the requests table on its own role (`ReadsAMeetingRequestBack`) before it acts, so no other caller of the router can make it say an answer the owner did not give;
- the router tells the person who asked, as the assistant whose turn asked, in the owner's time zone (`meetingAccepted`), and moves their open task in that conversation to the declared state (`meetingRequests.taskStates.accepted`, default `scheduled`) where its current state lists the move;
- schedules, with a task deadline schedule (`createTaskDeadlineSchedule`, a `meeting-request` firing on the classification's own group), the meeting's opening `openMinutesBefore` (default 2) before the start: the router reads the request again, starts the meeting in the conversation through the meetings run entry as the asking assistant, and posts the started card with its join link once (its request token), emailed to the conversation's people;
- the scheduler hands the deployment's mail function (`meeting-invitation`, transactional) the request's ids and times, where `notifications` is declared: the person who asked and the owner each get one email at their address on record, worded by the `meeting-invitation` template, with one `.ics` event attached (`METHOD:PUBLISH`, no organizer or attendees, the start in UTC, the conversation's link as its location, its UID the request id). An unsent mail is logged, and the answer stands.

**Decline** is said the same way (`meetingDeclined`) and moves the task to `taskStates.declined` (default `declined`); the assistant offers other times if the customer asks.

## 4. After the answer: the reminder, cancel, reschedule, withdraw, a no-show, and the lists

**Status:** Proposed 2026-12-06. The timings follow the host's current meeting lifecycle, which this replaces for the site: a reminder 15 minutes before the start, the opening at the start, and a no-show 5 minutes after it.

An accepted request already holds one timer, the opening (section 3). The lifecycle adds two more on the same scheduler, each a one-shot schedule on the classification's own group, named as `taskDeadlineScheduleName` names a task's (`event-deadlines.ts`) with the kind as a suffix, so each can be found, moved and deleted without a list:

| Timer | When | What the router does when it fires |
|---|---|---|
| `reminder` | `reminderMinutesBefore` (default 15, 0 for none) before the start | Reads the request; if it is still accepted at this start, says `meetingReminder` to the person in the conversation as the asking assistant, emailed to them from the `meeting-reminder` template's `email.*` sections, and raises `meeting-reminder` to the owner on the admin notice bus |
| `opening` | `openMinutesBefore` (default 2) before the start | As section 3 |
| `no-show` | `noShowMinutesAfter` (default 5) after the start | Reads the request; where the conversation's meeting conversation holds no attendee of the person who asked on a meeting running at the start (`lastMeeting.attendeeKeys`, which the meetings function writes as it creates each), raises `meeting-no-show` to the owner and writes the `meeting_no_show` audit line. The request itself is not written: the router reads the requests table and writes nothing there |

The owner is not a member of the customer's conversation, so the owner's side of both timers is an admin notice, carrying the request id, the start in the owner's time zone and the console link, never the customer's words. The router raises these two notices alone, granted only where the deployment declares `meeting-requests` (`backend/lambda/src/lib/router/meeting-answers.ts`; `backend/test/lib/an-accepted-meeting-reminds-both-sides-and-reports-a-no-show.test.ts`).

**Every timer re-reads the request when it fires** and acts only on the start it was scheduled for (`at` on the timer's input equals the request's start), so a timer a move or a cancel left behind does nothing. That is the guarantee, and no timer is deleted: each schedule deletes itself once it fires.

**Cancel** is a move on an accepted request still ahead, by one of two principals: the person who asked, from their conversation (`cancel_meeting`, a registered tool that takes a request id; the processor names the person and the conversation, never the model, and a request of another person or conversation is refused exactly as an unknown id is), or the owner, from the console (`POST /admin/meeting-requests/{requestId}/cancel` under `answer-meeting-requests`, at the revision the listing showed). The scheduler records `cancelled` with the actor on the condition the request is still accepted at that revision (`meeting-store.ts`), so the same cancel again changes nothing. It hands the request id to the router, as an answer does, which says `meetingCancelled` in the conversation as the asking assistant and moves the person's task to `taskStates.cancelled` (default `cancelled`) where its state lists the move. Both sides are mailed `meeting-cancellation`, its `.ics` the invitation's UID at `METHOD:CANCEL`, one `SEQUENCE` past the event's last and `STATUS:CANCELLED`, so each calendar removes the event it added. A cancel the customer makes raises the owner's `meeting-cancelled-by-customer` admin notice, with the start and the console link. No timer is deleted: each finds the request cancelled and does nothing. A cancelled meeting takes any waiting move of it with it (recorded `withdrawn`, with no notice of its own beside the cancel's), so a later accept of that move books nothing.

**Withdraw** is the same move on a request still waiting: the same tool and console route, recorded `withdrawn`, said as `meetingWithdrawn`, with no email (nothing was sent). It releases the person's open marker, so they may ask again, and raises the owner's `meeting-withdrawn-by-customer` admin notice.

**The open marker is freed by its own write.** An answer or a cancel records the request first, then deletes the person's open marker on the condition it names that request; a marker naming another request of theirs is left standing, and the request's answer stands either way (`meeting-store.ts`).

**Two accepts never book one time.** The owner's bookings item (`pk = bookings`) holds every accepted meeting's time ahead and a revision. An accept reads it consistently, refuses a time that overlaps a meeting still accepted (`NO_LONGER_FREE`, the same answer a busy calendar gives), and writes the answer and the new bookings in one transaction, on the condition the bookings are still at the revision it read. Of two overlapping accepts made at the same moment, one lands and the other is refused, and read again it is refused as no longer free. A booking whose meeting was cancelled or moved since is read from its own request and holds its time no longer.

**An answer the customer was not told is told again.** Every answer is recorded `untold` and the mark is removed once its hand-off to the conversation (`onAnswered`) is made. One whose hand-off failed answers `ANSWER_UNSENT`; the owner answering the same way again hands it off again, and once told, a repeat changes nothing and says it was repeated. Verified by: `a-meeting-request-reads-free-starts-from-one-grant.test.ts` ("the answer").

**Reschedule** is cancel's sibling on an accepted request still ahead. The person asks for another of the free starts (`reschedule_meeting`, a registered tool taking the request id and the new start; the processor names the person and the conversation, and the start is re-checked on a fresh read as `request_meeting`'s is). The scheduler withdraws the person's other waiting requests in this conversation, each on its own condition, and refuses the move before withdrawing anything where one waits in another conversation (`ALREADY_OPEN`, as a second request is). It then records a new waiting request with the same length, purpose and conversation that names the one it moves (`replaces`), the calendar event's UID (`calendarUid`, the first request's id) and its version (`sequence`, one higher), and raises `meeting-requested` as a request does. The accepted meeting stands until the owner answers: Accept records the new request accepted and retires the old one (`cancelled`, `replacedBy` the new id, on the condition it is still accepted), says `meetingMoved` rather than `meetingAccepted`, and mails `meeting-invitation` under the old UID at the higher `SEQUENCE`, so each calendar moves its event and nothing is said or mailed for the old request. Decline says `meetingMoveDeclined` with the time the meeting keeps, and a withdrawn move says `meetingMoveWithdrawn`; neither moves the person's task, which the standing meeting still holds. A retire refused at a changed revision is read again and retried once; one still refused answers the console `MOVE_UNRETIRED` (502), naming the old meeting to cancel, never a clean move.

**The owner's move.** The console moves an accepted meeting directly: it reads the owner's free starts for the meeting's length (`GET /admin/meeting-requests/starts`, the same read the person's turn makes), and the owner picks one (`POST /admin/meeting-requests/{requestId}/move`, at the revision the listing showed). The scheduler checks the start is free on a fresh read, records the moved request (without an open marker, since the person asked for nothing), and accepts it in the same step, so the person is told `meetingMoved` and mailed the moved invitation. A request of theirs still waiting stands, and an accept that is refused withdraws the moved request, so none the owner did not mean to leave waits in the list. The console's waiting list says which requests move a meeting, and the time they move.

**Every turn op is held to its conversation.** `request_meeting`, `my_meetings`, `cancel_meeting` and `reschedule_meeting` each read live that the person and the assistant are members of the conversation and that its `classification` tag is the classification the processor named, and refuse otherwise, or where the tag cannot be read; the classification picks the router every answer goes through.

**The lists.** The person's own requests still ahead, waiting or accepted, are read by a registered tool, `my_meetings`, bound to the asking person by the processor, never to a person the model names; the scheduler reads them through the table's `person` index (`ReadsOnePersonsRequests`). The owner's console lists the waiting requests and the accepted meetings ahead from one sparse index, `waiting`, keyed `1` while a request waits and `accepted` once accepted, and removed by a decline, a withdraw or a cancel (`ListsTheWaitingRequests`).

**Emails** are the mail function's transactional `meeting-invitation` and `meeting-cancellation` templates, both sent through its `meeting` alias, which the scheduler alone may invoke, and the reminder's own `email.*` sections. They carry times in the owner's time zone; worded per locale and per recipient's time zone (tenet D11) is **NOT BUILT**.

**Proving it**, in addition to the list below: a cancelled or rescheduled meeting's timers that still fire say nothing (the re-read guard); a person cannot cancel another person's request (an id whose request belongs to someone else is refused); the cancellation `.ics` carries the original UID; a reschedule leaves the accepted meeting standing until Accept.

## Proving it

- The reader's role: synth shows decrypt only under the declared owner's encryption context and reads only that grant's key; a decrypt under another person's context is denied (a deny test against the policy, and one dev run).
- The reader returns busy intervals' times alone: a fixture event with a title, attendees and a location yields only its start and end.
- `request_meeting` with a busy start, a start outside working hours, a second open request, and a purpose past its bound is refused.
- Accept on a time that has since become busy changes nothing; a repeated Accept books one meeting.
- A deployment without `meetingRequests` has no reader, no tool, no notice type and no console action.
- One dev run: the site's customer requests a time, the owner accepts in the console, the conversation shows the confirmation and, before the start, the join card.

## Decisions (owner, 2026-12-05: each as proposed)

1. **How the event reaches calendars.** Proposed: the grant stays `calendar.freebusy` only, and Accept emails each side an iCalendar (`.ics`) invitation from the deployment's sender, which their calendar adds. Writing the event through Google instead needs the `calendar.events` scope, which can read and change every event on the calendar; "free/busy only" and "writes the event through the connector" cannot both hold.
2. **Whose grant.** Proposed: the owner's own person grant (K3), read by a reader bound to that one person. The alternative, a deployment secret, is simpler, but it is a credential no person owns, which offboarding and revocation would not find.
3. **A meeting at a time.** Proposed: as above, recorded on the conversation, with a scheduled post of the join card. The smaller alternative is the calendar invitation alone, carrying a link to the conversation, with the meeting started there by whoever arrives first.
4. **Working hours, time zone, horizon and lengths.** Proposed: in the deployment's `meetingRequests` configuration (for the site: 9 to 5 Pacific, two months, 15, 30 or 60 minutes), never in the platform.
