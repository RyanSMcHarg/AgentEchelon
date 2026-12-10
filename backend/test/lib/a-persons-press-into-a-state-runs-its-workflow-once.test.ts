/**
 * A PERSON'S PRESS INTO A STATE RUNS ITS WORKFLOW ONCE (`task-pressed`): the lead acknowledges in Slack or the chat app, and PagerDuty
 * follows. A version declares a workflow on a machine's state (`presses: <machine>:<state>`); when a person's own press
 * takes a task into that state, the workflow runs beside the run that holds the task, once per entry:
 *  - only a person's press counts: a connector fact's move (PagerDuty's own acknowledgement), the runtime's, a deadline's and the
 *    model's run nothing, so what a vendor did is never sent back to it;
 *  - a confirmed send may begin such a workflow, since the press is the decision; on any other event it may not;
 *  - at run time the send reads the pressed task's own log, under the same rule as a send after a task step of the run's own;
 *  - `presses` is declared on `task-pressed` alone, names a machine a step may open and a state a press can enter that declares a
 *    notice (how the router hears it), and the integrated owner card acknowledges this way.
 */
import { eventWorkflowErrors, declaredWorkflowOn, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { eventNaturalKey } from '../../lambda/src/lib/event-natural-key';
import { notifyStepErrors } from '../../lambda/src/lib/notify-step';
import { sendConnectorEvent } from '../../lambda/src/lib/router/workflow-runs';
import { pressIsPrivate, pressOf } from '../../lambda/src/lib/workflow-task';
import { ACKNOWLEDGED_HERE_WORKFLOW, acknowledgedHere } from '../../../demo/portable-assistants/integrated/pagerduty-stages';
import { integratedOpsEventWorkflows } from '../../../demo/portable-assistants/integrated/integrated-workflows';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/app-1';
const ROOM = `${APP}/channel/incident-1`;
const RUN = 'run#incident-acknowledged-here#1';
const acknowledge = { connector: 'pagerduty', event: 'pagerduty.acknowledge', values: { incident: 'key' } } as const;
const SENDERS = () => ({ pagerduty: { vendor: 'pagerduty', events: ['acknowledge', 'resolve'], function: 'ae-connector-sender-pagerduty:router' } });

const task = (last: Record<string, unknown> | undefined, state = 'acknowledged') => ({
  taskId: 'evt-owner-1', taskType: 'incident_ownership', taskState: state, channelArn: ROOM,
  stateHistory: [{ to: 'open', by: 'system' }, ...(last ? [last] : [])],
});
const FACT = { connector: 'pagerduty', eventId: 'e-1', detailType: 'pagerduty.incident.acknowledge' };

describe('only a person\'s press runs a press workflow', () => {
  it('a press names the machine, the state, which entry, and who pressed', () => {
    expect(pressOf(task({ to: 'acknowledged', by: 'system', pressedBy: 'person-jordan' }) as never))
      .toEqual({ presses: 'incident_ownership:acknowledged', taskId: 'evt-owner-1', n: 1, by: 'person-jordan' });
  });

  it.each([
    ['PagerDuty\'s own acknowledgement (a connector fact)', { to: 'acknowledged', by: 'system', fact: FACT }],
    ['a connector fact that also names a person', { to: 'acknowledged', by: 'system', fact: FACT, pressedBy: 'person-jordan' }],
    ['the runtime, or a deadline', { to: 'acknowledged', by: 'system' }],
    ['the model', { to: 'acknowledged', by: 'tool' }],
    ['a press into another state than the one the task is in', { to: 'open', by: 'system', pressedBy: 'person-jordan' }],
    ['nothing since it opened', undefined],
  ])('DENY: a move by %s is no press', (_why, last) => {
    expect(pressOf(task(last) as never)).toBeUndefined();
  });

  it('a second entry is a second press, keyed apart', () => {
    const twice = { ...task(undefined), stateHistory: [
      { to: 'open', by: 'system' }, { to: 'acknowledged', by: 'system', pressedBy: 'p' }, { to: 'confirming_resolve', by: 'system', pressedBy: 'p' },
      { to: 'open', by: 'system', pressedBy: 'p' }, { to: 'acknowledged', by: 'system', pressedBy: 'p' },
    ] };
    expect(pressOf(twice as never)?.n).toBe(2);
    expect(eventNaturalKey('task-pressed', ROOM, undefined, undefined, undefined, { taskId: 'evt-owner-1', n: 2 })).toBe('pressed-evt-owner-1-2');
    expect(eventNaturalKey('task-pressed', ROOM, undefined, undefined, undefined, { taskId: 'evt-owner-1', n: 0 })).toBeUndefined();
  });
});

describe("a press on a pinned card is the room's", () => {
  it("a pinned task's press runs for the room, so its vendor send is not withheld; any other private task's stays private", () => {
    expect(pressIsPrivate({ visibility: 'private', workflowRun: { pinned: true } } as never)).toBe(false);
    expect(pressIsPrivate({ visibility: 'private', workflowRun: {} } as never)).toBe(true);
    expect(pressIsPrivate({ visibility: 'private' } as never)).toBe(true);
  });
});

describe('a press workflow is declared on the machine and state it runs for', () => {
  const wf = (over: Partial<EventWorkflow> & Record<string, unknown> = {}): EventWorkflow => ({
    on: 'task-pressed', presses: 'incident_ownership:acknowledged', types: ['ops'], initial: 'ack',
    states: { ack: { notify: acknowledge, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
    ...over,
  } as EventWorkflow);

  it('accepts a confirmed send as its first step: the press is the decision', () => {
    expect(eventWorkflowErrors('ack-here', wf())).toEqual([]);
  });

  it.each([
    ['no presses', { presses: undefined }, /presses names the machine and the state/],
    ['a machine no step may open', { presses: 'no_such_machine:acknowledged' }, /not a machine a step may open/],
    ['the machine\'s first state, which a task opens into', { presses: 'incident_ownership:open' }, /not a state of incident_ownership a press can enter/],
    ['a state with no notice, whose entry is never heard', { presses: 'incident_ownership:resolved' }, /declares no notice/],
    ['a malformed value', { presses: 'incident_ownership' }, /presses names the machine and the state/],
  ])('DENY: %s', (_why, over, msg) => {
    expect(eventWorkflowErrors('ack-here', wf(over as never)).join('\n')).toMatch(msg);
  });

  it('DENY: presses on any other event, and a confirmed send beginning a workflow no press started', () => {
    expect(eventWorkflowErrors('x', wf({ on: 'conversation-opened' } as never)).join('\n')).toMatch(/presses is declared only on a workflow that runs on task-pressed/);
    const states = { ack: { notify: acknowledge, onSuccess: 'done' }, done: { disposition: 'success' } };
    expect(notifyStepErrors(acknowledge, 'x', states, 'ack', 'ack').join()).toMatch(/a person's press starts/);
    expect(notifyStepErrors(acknowledge, 'x', states, 'ack', 'ack', { pressedStart: true })).toEqual([]);
  });

  it('a press runs only the workflow naming its machine and state; none answers for every press', () => {
    const own = { a: wf(), b: wf({ presses: 'incident_ownership:confirming_resolve' } as never) };
    expect(declaredWorkflowOn(own, 'task-pressed', 'incident_ownership:acknowledged')?.name).toBe('a');
    expect(declaredWorkflowOn(own, 'task-pressed', 'approval:approved')).toBeUndefined();
  });
});

describe('at run time the send reads the pressed task', () => {
  const run = async (last: Record<string, unknown> | undefined, o: { pressedTask?: string; channelArn?: string } = { pressedTask: 'evt-owner-1' }) => {
    const asked: unknown[] = [];
    const out = await sendConnectorEvent(acknowledge, ROOM, RUN, 'ack', [], {
      senders: SENDERS,
      row: async () => ({ watchedRefs: ['pagerduty#Q1ABCD2EFG'] }),
      task: async (id) => (id === 'evt-owner-1' && last ? { channelArn: o.channelArn ?? ROOM, workflowRun: { runKey: 'run#ops-room#1' }, stateHistory: [{ to: 'open', by: 'system' }, last] } : null),
      invoke: async (fn, payload) => { asked.push({ fn, payload }); return { ok: true, status: 200 }; },
      ...(o.pressedTask ? { pressedTask: o.pressedTask } : {}),
    }, { ack: { notify: acknowledge, onSuccess: 'done', onFailure: 'done' } });
    return { out, asked };
  };

  it('sends PagerDuty\'s acknowledge after the lead\'s press, naming them as who decided', async () => {
    const { out, asked } = await run({ to: 'acknowledged', by: 'system', pressedBy: 'person-jordan' });
    expect(out).toBe('sent');
    expect(asked).toEqual([{ fn: 'ae-connector-sender-pagerduty:router', payload: expect.objectContaining({ event: 'acknowledge', decidedBy: 'person-jordan', values: { incident: 'Q1ABCD2EFG' } }) }]);
  });

  it.each([
    ['PagerDuty\'s own acknowledgement', { to: 'acknowledged', by: 'system', fact: FACT }],
    ['the runtime', { to: 'acknowledged', by: 'system' }],
  ])('DENY: sends nothing after a move by %s, and never asks the sender', async (_why, last) => {
    const { out, asked } = await run(last);
    expect(out).toBe('unconfirmed');
    expect(asked).toEqual([]);
  });

  it('DENY: a run no press started reads no task, and a pressed task of another conversation confirms nothing', async () => {
    expect((await run({ to: 'acknowledged', by: 'system', pressedBy: 'p' }, {})).out).toBe('unconfirmed');
    expect((await run({ to: 'acknowledged', by: 'system', pressedBy: 'p' }, { pressedTask: 'evt-owner-1', channelArn: `${APP}/channel/other` })).out).toBe('unconfirmed');
  });
});

describe('the integrated owner card acknowledges in PagerDuty this way', () => {
  it('declares the press workflow, and PagerDuty\'s own acknowledgement moves the card without a send', () => {
    const wfs = integratedOpsEventWorkflows();
    expect(wfs[ACKNOWLEDGED_HERE_WORKFLOW]).toMatchObject({ on: 'task-pressed', presses: 'incident_ownership:acknowledged' });
    expect(wfs[ACKNOWLEDGED_HERE_WORKFLOW].states.acknowledge.notify).toEqual(acknowledge);
    // PAGERDUTY'S ECHO OF THE SEND IS SET ASIDE, so the room is told here, and only once PagerDuty took it.
    expect([wfs[ACKNOWLEDGED_HERE_WORKFLOW].states.acknowledge.onSuccess, wfs[ACKNOWLEDGED_HERE_WORKFLOW].states.acknowledge.onFailure]).toEqual(['tell', 'done']);
    expect(wfs[ACKNOWLEDGED_HERE_WORKFLOW].states.tell.send).toMatchObject({ template: 'incident-acknowledged', to: 'room' });
    expect(wfs['ops-room'].states['lead-task'].task?.movedBy).toEqual({ 'pagerduty.incident.resolve': 'resolved', 'pagerduty.incident.acknowledge': 'acknowledged' });
    expect(Object.keys(acknowledgedHere())).toEqual([ACKNOWLEDGED_HERE_WORKFLOW]);
  });
});
