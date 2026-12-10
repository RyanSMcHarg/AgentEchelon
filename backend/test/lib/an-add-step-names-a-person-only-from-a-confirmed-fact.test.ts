/**
 * AN ADD STEP NAMES A PERSON ONLY FROM A CONFIRMED CONNECTOR FACT (ADR-069 decisions 3 and 9).
 *
 * `person` names the run value holding the person to add, and the only two that may are the ones the router sets from a
 * confirmed fact's record, last: `event:person` and `event:assignees`. A received hand-off's values are spread into the run
 * first, so a hand-off field named `person` or `assignees` is dropped there and never stands in for the fact's.
 */
import { eventWorkflowErrors } from '../../lambda/src/lib/event-workflow';
import { withoutFactPeople } from '../../lambda/src/lib/router/watch-events';

const wf = (add: unknown) => ({ on: 'event-received', types: ['ops'], initial: 'a', states: { a: { add, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } } });

describe('an add step names a person only from a confirmed connector fact', () => {
  it.each(['event:person', 'event:assignees'])('takes %s', (person) => {
    expect(eventWorkflowErrors('w', wf({ role: 'responder', person }) as never)).toEqual([]);
  });

  it.each(['event:lead', 'event:id', 'event:assignee', 'event:Person', 'task:value:person'])('DENY: %s is refused', (person) => {
    expect(eventWorkflowErrors('w', wf({ role: 'responder', person }) as never).join('\n')).toMatch(/person names the holder a confirmed connector fact admitted/);
  });

  it('DENY: a received hand-off\'s person and assignees never reach the run; its other values do', () => {
    const arn = 'arn:aws:chime:us-east-1:111122223333:app-instance/app/user/victim';
    expect(withoutFactPeople({ person: arn, assignees: [arn], id: 'INC-1', severity: 'high' })).toEqual({ id: 'INC-1', severity: 'high' });
    expect(withoutFactPeople(undefined)).toEqual({});
  });
});
