/**
 * A PRIVATE RUN ADDS NO ONE (`reachesBeyondRequester`, `event-workflow.ts`). An add step brings a role's holders into the
 * conversation, where they read what the run is about, so a run that is private to its requester (a reopened private task, a
 * private message that changed the subject) withholds its add steps as it withholds every step that reaches beyond the requester.
 *
 * DENY: a private run never asks the creator to add anyone. A run the room sees adds as declared.
 */
import { reachesBeyondRequester, runEventWorkflow, type EventRunContext, type EventRunDeps, type EventWorkflow } from '../../lambda/src/lib/event-workflow';

const wf = {
  on: 'person-joined', initial: 'add',
  states: {
    add: { add: { role: 'responder' }, onSuccess: 'done', onFailure: 'done' },
    done: { disposition: 'success' },
  },
} as unknown as EventWorkflow;

const ctx = (privateRun: boolean): EventRunContext => ({
  event: 'person-joined', channelArn: 'arn:c', eventPerson: 'arn:x/user/p', values: {},
  ...(privateRun ? { privateRun: true, requester: 'arn:x/user/p' } : {}),
  gate: { lookup: () => undefined, values: {}, callSite: { identitySettled: true, conversationSettled: true, subjectSettled: true } as never },
});

function deps(): { d: EventRunDeps; asked: unknown[] } {
  const asked: unknown[] = [];
  const d: EventRunDeps = {
    claimRun: async () => true, claimStep: async () => true, mentionName: async () => '', dispatchAgent: async () => true,
    send: async () => true,
    addRole: async (step) => { asked.push(step); return 'requested'; },
  };
  return { d, asked };
}

it('an add step reaches beyond the requester', () => {
  expect(reachesBeyondRequester(wf.states.add, ctx(true))).toBe(true);
});

it('DENY: a private run asks no one to be added', async () => {
  const { d, asked } = deps();
  await runEventWorkflow('w', wf, ctx(true), d);
  expect(asked).toEqual([]);
});

it('a run the room sees adds as declared', async () => {
  const { d, asked } = deps();
  await runEventWorkflow('w', wf, ctx(false), d);
  expect(asked).toEqual(['add']);
});
