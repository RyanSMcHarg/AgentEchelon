/**
 * A VISIT'S EVENTS (DESIGN-PROCESSES section 14.2): `registered` and `visit-became-person`, named by the visitor classification's
 * creator for its own visitor's conversation, run the visitor assistant's workflow there and nowhere else.
 *
 *  - Both carry the person (`event:person`), the path, and when the visit started and how many messages it holds.
 *  - A workflow on either declares the one type a visit is, `guest-visitor`.
 *  - DENY: a workflow on `visit-became-person` takes only send, opening and handoff steps, which complete within the call that
 *    named it: the claim or the bind deletes the conversation once that call returns, so nothing may wait.
 *  - DENY: the router takes a naming only for a channel of its own instance, a person who is an AppInstanceUser of it, one of
 *    the two paths, and a bounded message count. The creator's half (a conversation that is not a visit, a members creator) is
 *    `the-visit-carries-over-with-nothing-to-click.test.ts`.
 */
import { eventWorkflowErrors, MAX_VISIT_MESSAGES_COUNTED, VISIT_EVENTS, VISIT_PATHS, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { visitNamingProblem } from '../../lambda/src/lib/router/visit-events';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const PERSON = `${APP}/user/0190c0de-0000-7000-8000-00000000000b`;
const VISIT = `${APP}/channel/conv-guest-visitor-1800000000000-abcdef012345`;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const BECAME: EventWorkflow = {
  on: 'visit-became-person',
  types: ['guest-visitor'],
  initial: 'thanks',
  states: {
    thanks: { send: { to: { people: 'event:person' }, template: 'workflow-subject-welcome', mention: { name: 'event:person' } }, onSuccess: 'done', onFailure: 'done' },
    done: { disposition: 'success' },
  },
} as unknown as EventWorkflow;

describe('the visit\'s events', () => {
  it('are registered and visit-became-person, over the two paths a visit takes', () => {
    expect(VISIT_EVENTS).toEqual(['registered', 'visit-became-person']);
    expect(VISIT_PATHS).toEqual(['registered', 'signed-up']);
  });

  it('a workflow on visit-became-person in the visitor\'s conversation, sending to the person, is valid', () => {
    expect(eventWorkflowErrors('became', BECAME)).toEqual([]);
    expect(eventWorkflowErrors('registered', { ...clone(BECAME), on: 'registered' })).toEqual([]);
  });

  it('DENY: a workflow on either declares the one type a visit is', () => {
    for (const on of VISIT_EVENTS) {
      const elsewhere = { ...clone(BECAME), on, types: ['customer-engagement'] };
      expect(eventWorkflowErrors('w', elsewhere).join('\n')).toMatch(new RegExp(`runs on ${on}, so it declares the one type a visit is, guest-visitor`));
      expect(eventWorkflowErrors('w', { ...clone(BECAME), on, types: undefined }).join('\n')).toMatch(/declares the one type a visit is/);
    }
  });

  it.each([
    ['an agent step', { agent: { prompt: 'join-recap', to: 'room', deadlineMs: 20_000 }, onSuccess: 'done', onFailure: 'done' }],
    ['a wait', { wait: { for: 'reply', timeoutMs: 60_000 }, onSuccess: 'done', onFailure: 'done' }],
    ['a task', { task: { title: 'follow up' }, onSuccess: 'done', onFailure: 'done' }],
  ])('DENY: visit-became-person refuses %s, since the conversation is deleted once the call returns', (_what, step) => {
    const waits = clone(BECAME);
    (waits.states as Record<string, unknown>).later = step;
    (waits.states.thanks as { onSuccess: string }).onSuccess = 'later';
    expect(eventWorkflowErrors('became', waits).join('\n')).toMatch(/states\.later waits \(\w+\); a run on visit-became-person takes only send, opening, handoff steps/);
  });

  it('DENY: a visit hands off the person it became: a hand-off field named person reads event:person and nothing else', () => {
    const handsOff = (person: string) => {
      const wf = clone(BECAME);
      (wf.states as Record<string, unknown>).hand = { handoff: { process: 'chat-onboarding', name: 'new-person', fields: { person, path: 'event:path' } }, onSuccess: 'done', onFailure: 'done' };
      (wf.states.thanks as { onSuccess: string }).onSuccess = 'hand';
      return eventWorkflowErrors('became', wf).join('\n');
    };
    expect(handsOff('event:person')).not.toMatch(/handoff\.fields\.person reads event:person/);
    for (const other of ['task:value:person', 'event:key', 'value:someone']) expect(handsOff(other)).toMatch(/states\.hand\.handoff\.fields\.person reads event:person/);
  });

  it('registered may wait: its conversation stands until the claim', () => {
    const waits = { ...clone(BECAME), on: 'registered' } as EventWorkflow;
    (waits.states as Record<string, unknown>).later = { agent: { prompt: 'join-recap', to: 'room', deadlineMs: 20_000 }, onSuccess: 'done', onFailure: 'done' };
    (waits.states.thanks as { onSuccess: string }).onSuccess = 'later';
    expect(eventWorkflowErrors('registered', waits).join('\n')).not.toMatch(/takes only send, opening, handoff/);
  });

  it('carry their person: a mention of event:person binds on either', () => {
    for (const on of VISIT_EVENTS) {
      expect(eventWorkflowErrors('w', { ...clone(BECAME), on }).join('\n')).not.toMatch(/binds event:person, which only/);
    }
  });
});

describe('DENY: the router takes a visit\'s naming only in its own shape', () => {
  const ok = { event: 'visit-became-person' as const, channelArn: VISIT, personArn: PERSON, path: 'registered' as const, visitStartedAt: '2026-12-07T10:00:00.000Z', messages: 12 };

  it('accepts a naming of this instance, with its values', () => {
    expect(visitNamingProblem(ok, APP)).toBeUndefined();
    expect(visitNamingProblem({ ...ok, event: 'registered', visitStartedAt: undefined, messages: undefined }, APP)).toBeUndefined();
  });

  it.each([
    ['another event', { event: 'person-joined' }],
    ['another instance\'s channel', { channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/x' }],
    ['a person of another instance', { personArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/user/x' }],
    ['an assistant as the person', { personArn: `${APP}/bot/greeter` }],
    ['a path outside the two', { path: 'admin' }],
    ['a start that is no time', { visitStartedAt: 'yesterday' }],
    ['a count past its bound', { messages: MAX_VISIT_MESSAGES_COUNTED + 1 }],
    ['a count that is no integer', { messages: 1.5 }],
  ])('refuses %s', (_what, over) => {
    expect(visitNamingProblem({ ...ok, ...over } as never, APP)).toEqual(expect.any(String));
  });
});
