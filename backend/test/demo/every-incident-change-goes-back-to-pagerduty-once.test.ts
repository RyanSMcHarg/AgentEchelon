/**
 * EVERY INCIDENT CHANGE GOES BACK TO PAGERDUTY ONCE (demo/portable-assistants/integrated/PLAN.md section 4; ADR-069 decisions 6 and 11).
 * The integrated Ops version, a delta on the client edition's, maps each row of the status table that sends:
 *  - the lead's Resolve sends `resolve` from the owner task's resolve edge, and PagerDuty's own resolve, which moves the same task,
 *    finds no person's press and sends nothing back;
 *  - each milestone sends `add_note` naming it: customers impacted and the initial notice approved (each from the account team's
 *    conversation, as it is opened and as the notice is approved, for the incident that opened it), root cause complete and review
 *    complete;
 *  - every send reads the incident from the conversation's watched key, and goes on whatever its outcome.
 * The client edition's version sends nothing, and every workflow of the integrated version is valid as written.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { eventWorkflowErrors, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { opsEventWorkflows } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { PAGERDUTY_CONNECTOR, integratedOpsEventWorkflows } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { INTEGRATED_CONVERSATION_TYPES, integratedPagerDutyConnector } from '../../../demo/portable-assistants/integrated/deployment-config';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';

// THE SERVICE TEAM'S CONVERSATION TYPES ARE THE DEPLOYMENT'S, as its registry rows install them in every handler.
beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

// THE SENDS TO PAGERDUTY, as notify steps and as the vendor events a send carries (`then`); the Zoom call's create (Phase 5) is
// `a-zoom-meeting-is-created-only-for-the-asking-conversation`'s.
const notifies = (wfs: Record<string, EventWorkflow>) => Object.entries(wfs).flatMap(([wf, w]) => Object.entries(w.states)
  .flatMap(([step, s]) => [...(s.notify ? [s.notify] : []), ...(s.send?.then ?? [])].filter((n) => n.event.startsWith('pagerduty.')).map((notify) => ({ wf, step, s: { ...s, notify } }))));

describe('every incident change goes back to PagerDuty once', () => {
  const integrated = integratedOpsEventWorkflows();

  it('keeps every workflow of the integrated version valid', () => {
    for (const [k, wf] of Object.entries(integrated)) expect({ k, errors: eventWorkflowErrors(k, wf) }).toEqual({ k, errors: [] });
  });

  it('sends resolve from the lead\'s resolve of the owner task, with the room\'s resolve', () => {
    const room = integrated['ops-room'].states;
    expect(room['lead-task'].task).toMatchObject({ by: { participantRole: 'lead' }, movesTo: 'resolved', movedBy: { 'pagerduty.incident.resolve': 'resolved' } });
    // THE ROOM IS TOLD, THE STATUS SAYS RESOLVED (Phase 4b step 7), THE CALL IS ENDED (Phase 5), THEN PAGERDUTY IS RESOLVED, by one step
    // reached from the owner task's press alone, so each confirmed event follows a person's decision (WT83).
    expect(room.resolved.send).toMatchObject({ template: 'incident-resolved', restatus: { template: 'incident-status', status: 'resolved' } });
    expect(room.resolved.send?.then).toEqual([
      { connector: 'zoom', event: 'zoom.end_meeting', values: { meeting: 'key' } },
      { connector: PAGERDUTY_CONNECTOR, event: 'pagerduty.resolve', values: { incident: 'key' } },
    ]);
    for (const gone of ['end-call', 'pd-resolve', 'status-resolved']) expect(room[gone]).toBeUndefined();
  });

  it('sends a note for each milestone, once on each path, and goes on as before', () => {
    const milestones = notifies(integrated).filter(({ s }) => s.notify!.event === 'pagerduty.add_note')
      .map(({ wf, step, s }) => ({ wf, step, milestone: (s.notify!.values.milestone as { is: string }).is, from: s.notify!.from, then: s.onSuccess, also: s.onFailure }));
    expect(milestones).toEqual(expect.arrayContaining([
      { wf: 'customer-messaging', step: 'pd-note-impact', milestone: 'customers-impacted', from: 'opener', then: 'accounts', also: 'accounts' },
      { wf: 'ops-room', step: 'pd-note-root-cause', milestone: 'root-cause-complete', from: undefined, then: 'review-draft', also: 'review-draft' },
      { wf: 'ops-room', step: 'pd-note-review', milestone: 'review-complete', from: undefined, then: 'done', also: 'done' },
      { wf: 'customer-messaging', step: 'pd-note-initial', milestone: 'initial-notice-approved', from: 'opener', then: 'tell-initial', also: 'tell-initial' },
    ]));
    expect(milestones).toHaveLength(4);
    const room = integrated['ops-room'].states;
    // CUSTOMERS IMPACTED IS SAID FROM THE ACCOUNT TEAM'S CONVERSATION AS IT OPENS, whichever path of the incident opened it.
    expect(integrated['customer-messaging'].states.opening).toMatchObject({ onSuccess: 'pd-note-impact', onFailure: 'pd-note-impact' });
    expect(room.messaging.onSuccess).toBe('tell-messaging');
    expect(room['messaging-now'].onSuccess).toBe('tell-messaging-now');
    expect(room['investigation-complete'].onSuccess).toBe('pd-note-root-cause');
    expect(room.review.onSuccess).toBe('pd-note-review');
    const approvals = ['initial-approval', 'initial-revise'].map((k) => integrated['customer-messaging'].states[k].onSuccess);
    for (const a of approvals) expect(a).toEqual(expect.arrayContaining([expect.objectContaining({ to: 'pd-note-initial', when: { 'task:state': 'approved' } })]));
  });

  it('reads every incident from the watched key, through the connector the edition declares, which sends each event', () => {
    const declared = integratedPagerDutyConnector() as { id: string; sends: { events: string[] } };
    for (const { s } of notifies(integrated)) {
      expect(s.notify!.connector).toBe(declared.id);
      expect(s.notify!.values.incident).toBe('key');
      expect(declared.sends.events).toContain(s.notify!.event.split('.')[1]);
    }
  });

  it('DENY: the client edition\'s version sends nothing to PagerDuty', () => {
    expect(notifies(opsEventWorkflows())).toEqual([]);
  });
});
