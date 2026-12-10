/**
 * AN UNCONFIRMED OUTBOUND ACTION IS REFUSED (WT83; ADR-069 decision 6). An event that changes the vendor record (PagerDuty's resolve
 * and acknowledge) is sent only after a person's decision in the same run:
 *  - when the version is stored, a `notify` step of such an event is refused unless every step reaching it is the success or resolve
 *    edge of a task a person works; a step an assistant works, a send, a failure edge and the run's first step each refuse it;
 *  - at run time the router sends it only where the task the run came from shows, on its own log, a person's card press as its last
 *    move. A move a connector fact made (PagerDuty's own resolve) or one the runtime made sends nothing, and the sender is not asked.
 * A note (`add_note`), which changes no state, needs no decision. A private run sends nothing.
 */
import { eventWorkflowErrors, reachesBeyondRequester, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { notifyStepErrors } from '../../lambda/src/lib/notify-step';
import { sendConnectorEvent } from '../../lambda/src/lib/router/workflow-runs';
import { eventTaskId } from '../../lambda/src/lib/event-task';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/app-1';
const ROOM = `${APP}/channel/incident-1`;
const RUN = 'run#ops-room#1';
const resolve = { connector: 'pagerduty', event: 'pagerduty.resolve', values: { incident: 'key' } } as const;
const SENDERS = () => ({ pagerduty: { vendor: 'pagerduty', events: ['resolve', 'add_note'], function: 'ae-connector-sender-pagerduty:router' } });

const states = (before: Record<string, unknown>): Record<string, unknown> => ({
  start: { send: { to: 'room', template: 'x' }, onSuccess: 'owner', onFailure: 'owner' },
  ...before,
  'pd-resolve': { notify: resolve, onSuccess: 'done', onFailure: 'done' },
  done: { disposition: 'success' },
});
const errs = (s: Record<string, unknown>) => notifyStepErrors(resolve, 'states.pd-resolve.notify', s, 'pd-resolve', 'start');

describe('an unconfirmed outbound action is refused', () => {
  describe('when the version is stored', () => {
    it('accepts a resolve reached by the success or resolve edge of a task a person works', () => {
      expect(errs(states({ owner: { task: { machine: 'incident_ownership', by: { participantRole: 'lead' }, movesTo: 'pd-resolve' }, onSuccess: 'done', onFailure: 'done' } }))).toEqual([]);
      expect(errs(states({ owner: { task: { machine: 'approval', by: { participantRole: 'lead' } }, onSuccess: 'pd-resolve', onFailure: 'done' } }))).toEqual([]);
    });

    it.each([
      ['a task an assistant works', { owner: { task: { machine: 'approval', by: { assistantRole: 'ops' } }, onSuccess: 'pd-resolve', onFailure: 'done' } }],
      ['a send', { owner: { send: { to: 'room', template: 'x' }, onSuccess: 'pd-resolve', onFailure: 'done' } }],
      ['a person\'s task that failed', { owner: { task: { machine: 'approval', by: { participantRole: 'lead' } }, onSuccess: 'done', onFailure: 'pd-resolve' } }],
      ['a person\'s task and also a send', { owner: { task: { machine: 'approval', by: { participantRole: 'lead' } }, onSuccess: 'pd-resolve', onFailure: 'done' }, other: { send: { to: 'room', template: 'x' }, onSuccess: 'pd-resolve' } }],
      ['nothing at all', { owner: { send: { to: 'room', template: 'x' }, onSuccess: 'done' } }],
    ])('refuses a resolve reached from %s', (_why, before) => {
      expect(errs(states(before)).join('\n')).toMatch(/reached only from the success or resolve edge of a task a person works/);
    });

    it('refuses a resolve that is the run\'s first step', () => {
      expect(notifyStepErrors(resolve, 'x', { 'pd-resolve': { notify: resolve } }, 'pd-resolve', 'pd-resolve').join()).toMatch(/a task a person works/);
    });

    it('needs no decision for a note, which changes no state', () => {
      const n = { connector: 'pagerduty', event: 'pagerduty.add_note', values: { incident: 'key', milestone: { is: 'review-complete' } } };
      expect(notifyStepErrors(n, 'x', { start: { send: { to: 'room', template: 'x' }, onSuccess: 'n' }, n: { notify: n } }, 'n', 'start')).toEqual([]);
    });

    it('takes a notify step as one kind of step in a workflow', () => {
      const wf: EventWorkflow = {
        on: 'conversation-opened', types: ['ops'], initial: 'owner',
        states: {
          owner: { task: { machine: 'approval', by: { participantRole: 'lead' } }, onSuccess: 'pd-resolve', onFailure: 'done' },
          'pd-resolve': { notify: resolve, onSuccess: 'done', onFailure: 'done' },
          done: { disposition: 'success' },
        },
      } as unknown as EventWorkflow;
      expect(eventWorkflowErrors('w', wf).filter((e) => /notify/.test(e))).toEqual([]);
      const bad = JSON.parse(JSON.stringify(wf));
      bad.states.owner.task.by = { assistantRole: 'ops' };
      expect(eventWorkflowErrors('w', bad).join('\n')).toMatch(/a task a person works/);
    });

    it('withholds a notify step on a private run', () => {
      expect(reachesBeyondRequester({ notify: resolve } as never, { privateRun: true } as never)).toBe(true);
    });
  });

  describe('at run time', () => {
    const run = async (last: Record<string, unknown> | undefined, opts: { channelArn?: string; runKey?: string } = {}) => {
      const asked: unknown[] = [];
      const out = await sendConnectorEvent(resolve, ROOM, RUN, 'pd-resolve', [{ step: 'owner', outcome: 'resolved' }] as never, {
        senders: SENDERS,
        row: async () => ({ watchedRefs: ['pagerduty#Q1ABCD2EFG'] }),
        task: async (id) => (id === eventTaskId(RUN, 'owner') && last
          ? { channelArn: opts.channelArn ?? ROOM, workflowRun: { runKey: opts.runKey ?? RUN }, stateHistory: [{ to: 'open', by: 'system' }, last] } : null),
        invoke: async (fn, payload) => { asked.push({ fn, payload }); return { ok: true, status: 200 }; },
      }, { owner: { task: { by: 'subject', movesTo: 'pd-resolve' } }, 'pd-resolve': { notify: resolve, onSuccess: 'done', onFailure: 'done' } });
      return { out, asked };
    };

    it('sends after a person\'s press, naming them as who decided', async () => {
      const { out, asked } = await run({ to: 'resolved', by: 'system', pressedBy: 'person-1' });
      expect(out).toBe('sent');
      expect(asked).toEqual([{ fn: 'ae-connector-sender-pagerduty:router', payload: expect.objectContaining({ event: 'resolve', decidedBy: 'person-1', values: { incident: 'Q1ABCD2EFG' } }) }]);
    });

    it.each([
      ['PagerDuty\'s own resolve (a connector fact)', { to: 'resolved', by: 'system', fact: { connector: 'pagerduty', eventId: 'e-1', detailType: 'pagerduty.incident.resolve' } }],
      ['a connector fact that also names a person', { to: 'resolved', by: 'system', fact: { connector: 'pagerduty', eventId: 'e-1', detailType: 'pagerduty.incident.resolve' }, pressedBy: 'person-1' }],
      ['the runtime', { to: 'resolved', by: 'system' }],
      ['the model', { to: 'resolved', by: 'tool' }],
      ['no task at all', undefined],
    ])('sends nothing after a move by %s, and never asks the sender', async (_why, last) => {
      const { out, asked } = await run(last as Record<string, unknown> | undefined);
      expect(out).toBe('unconfirmed');
      expect(asked).toEqual([]);
    });

    it('sends nothing where the task is of another conversation or run', async () => {
      expect((await run({ to: 'resolved', by: 'system', pressedBy: 'p' }, { channelArn: `${APP}/channel/other` })).out).toBe('unconfirmed');
      expect((await run({ to: 'resolved', by: 'system', pressedBy: 'p' }, { runKey: 'run#other' })).out).toBe('unconfirmed');
    });
  });
});
