/**
 * AN ADD STEP GOES ON FROM ITS CREATOR'S ANSWER: an add step that asked the creator waits, and the creator's hand-back
 * continues the run on the step's success edge when holders were added and on its failure edge otherwise. Both routers'
 * doors admit an add step's hand-back, because they share `continuableStep` with `continueAfter`.
 */
import { continuableStep, continueAfter, ADD_STEP_ADDED, type EventRunContext, type EventRunDeps, type EventWorkflow } from '../../lambda/src/lib/event-workflow';

const wf = {
  on: 'person-joined', initial: 'add',
  states: {
    add: { add: { role: 'responder' }, onSuccess: 'added', onFailure: 'not-added' },
    added: { send: { to: 'joined', template: 'workflow-step-withheld' }, onSuccess: 'done', onFailure: 'done' },
    'not-added': { send: { to: 'joined', template: 'workflow-step-withheld' }, onSuccess: 'done', onFailure: 'done' },
    done: { disposition: 'success' },
  },
} as unknown as EventWorkflow;

const ctx: EventRunContext = {
  event: 'person-joined', channelArn: 'arn:c', eventPerson: 'arn:x/user/p', values: {},
  gate: { lookup: () => undefined, values: {}, callSite: { identitySettled: true, conversationSettled: true, subjectSettled: true } as never },
};

function deps(sent: string[]): EventRunDeps {
  return {
    claimRun: async () => true, claimStep: async () => true, mentionName: async () => '', dispatchAgent: async () => true,
    send: async ({ step }) => { sent.push(step); return true; },
  };
}

describe('an add step\'s hand-back', () => {
  it('is a step a hand-back may continue', () => {
    expect(continuableStep(wf, 'add')).toBe(true);
  });

  it('holders added take the success edge', async () => {
    const sent: string[] = [];
    const out = await continueAfter('w', wf, ctx, { step: 'add', outcome: ADD_STEP_ADDED }, deps(sent));
    expect(out.ran).toBe(true);
    expect(sent).toEqual(['added']);
  });

  it('nobody added, or the add timed out, takes the failure edge', async () => {
    for (const outcome of ['no-holder', 'timed-out']) {
      const sent: string[] = [];
      await continueAfter('w', wf, ctx, { step: 'add', outcome }, deps(sent));
      expect(sent).toEqual(['not-added']);
    }
  });

  it('a send step is still not one a hand-back may continue', () => {
    expect(continuableStep(wf, 'added')).toBe(false);
  });
});
