/**
 * AN EVENT VALUE REACHES THE RUN ONLY AS DECLARED (DESIGN-EVENT-TARGETS section 14.2, WT136).
 *
 * Another system tells AE something through an event, and the trigger declares which of the event's values its run reads: a name,
 * a type and a path under `$.detail.`. What it proves:
 *  - each declared value is read at its path and checked against its type; the three a host's form adds (`email`, `url`, `text`)
 *    are bounded and normalized;
 *  - DENY: a value of the wrong type, missing, null, or not declared reaches no run, and a declaration a run may not take is refused;
 *  - an opener reads only its declared values, and the router keeps only those the `conversation-opened` workflow declares alike;
 *  - a workflow may declare what it receives only on the two events a trigger delivers values to, and a condition may read a
 *    deciding value (`enum`, `boolean`, `number`) and never a fenced one.
 */
import {
  MAX_EVENT_VALUES, MAX_TEXT_VALUE, VALUE_FENCE, eventValuesOf, fenceIn, openedValues, receivedEventValues, receivedGateValues, typedEventValue, valueAt,
} from '../../lambda/src/lib/event-values';
import { openerEventValues } from '../../lib/config/event-openers';
import { eventWorkflowErrors } from '../../lambda/src/lib/event-workflow';

const PERSON = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/p1';
const JOIN = {
  accountType: { type: 'enum' as const, values: ['recruiter', 'general', 'skipped'] },
  company: { type: 'text' as const, path: '$.detail.answers.company' },
  jobUrl: { type: 'url' as const, path: '$.detail.answers.jobUrl' },
  email: { type: 'email' as const },
};

describe('each type is checked', () => {
  it('a value of its type passes, normalized', () => {
    expect(typedEventValue(' Ada@Example.com ', { type: 'email' })).toBe('ada@example.com');
    expect(typedEventValue('https://jobs.example.com/1', { type: 'url' })).toBe('https://jobs.example.com/1');
    expect(typedEventValue('Line one\nline\u0007 two', { type: 'text' })).toBe('Line one line two');
    expect(typedEventValue('x'.repeat(MAX_TEXT_VALUE + 50), { type: 'text' })).toHaveLength(MAX_TEXT_VALUE);
    expect(typedEventValue(3, { type: 'number' })).toBe('3');
    expect(typedEventValue('recruiter', JOIN.accountType)).toBe('recruiter');
  });

  it('DENY: a value outside its type is left out', () => {
    expect(typedEventValue('not an address', { type: 'email' })).toBeUndefined();
    expect(typedEventValue('http://jobs.example.com', { type: 'url' })).toBeUndefined();
    expect(typedEventValue('https://user:pw@jobs.example.com', { type: 'url' })).toBeUndefined();
    expect(typedEventValue('https://10.0.0.1/a', { type: 'url' })).toBeUndefined();
    expect(typedEventValue({ text: 'x' }, { type: 'text' })).toBeUndefined();
    expect(typedEventValue('admin', JOIN.accountType)).toBeUndefined();
    expect(typedEventValue(null, { type: 'number' })).toBeUndefined();
  });
});

describe('the declaration', () => {
  it('takes a path under the detail and the eight types', () => {
    expect(eventValuesOf(JOIN)).toEqual({ values: JOIN });
  });

  it('DENY: a reserved name, the fence, a value past the cap, a path outside the detail, or another key is refused', () => {
    expect(eventValuesOf({ person: { type: 'id' } })).toHaveProperty('error');
    expect(eventValuesOf({ [VALUE_FENCE]: { type: 'text' } })).toHaveProperty('error');
    expect(eventValuesOf(Object.fromEntries(Array.from({ length: MAX_EVENT_VALUES + 1 }, (_, i) => [`v${i}`, { type: 'number' }])))).toHaveProperty('error');
    expect(eventValuesOf({ a: { type: 'text', path: '$.resources[0]' } })).toHaveProperty('error');
    expect(eventValuesOf({ a: { type: 'text', path: '$.detail' } })).toHaveProperty('error');
    expect(eventValuesOf({ a: { type: 'text', grants: 'premium' } })).toHaveProperty('error');
    expect(eventValuesOf({ a: { type: 'clearance' } })).toHaveProperty('error');
  });
});

describe('a run receives the declared values and the fence over the typed ones', () => {
  const event = { detail: { accountType: 'recruiter', email: 'ada@example.com', answers: { company: 'Acme', jobUrl: 'https://jobs.example.com/1' }, extra: 'never read' } };

  it('reads each at its path, and records which are fenced and whose they are', () => {
    const out = receivedEventValues(JOIN, (name, v) => valueAt(event, v.path ?? `$.detail.${name}`), { owner: PERSON });
    expect(out).toMatchObject({ accountType: 'recruiter', company: 'Acme', jobUrl: 'https://jobs.example.com/1', email: 'ada@example.com' });
    expect(out).not.toHaveProperty('extra');
    expect(fenceIn(out)).toEqual({ owner: PERSON, names: { company: 'text', jobUrl: 'url', email: 'email' } });
  });

  it('an opener reads only what it declares', () => {
    expect(openerEventValues({ eventValues: JOIN }, event)).toEqual({
      declared: JOIN, read: { accountType: 'recruiter', email: 'ada@example.com', company: 'Acme', jobUrl: 'https://jobs.example.com/1' },
    });
    expect(openerEventValues({}, event)).toBeUndefined();
  });

  it('DENY: the router keeps only the values the workflow declares alike, and checks each again', () => {
    const received = { declared: JOIN, read: { accountType: 'admin', company: 'Acme', jobUrl: 'https://jobs.example.com/1', email: 'ada@example.com' } };
    const receives = { accountType: JOIN.accountType, company: JOIN.company, jobUrl: { type: 'text' as const } };
    const out = openedValues(receives, received, PERSON, true);
    // `accountType` fails the workflow's own enum, `jobUrl` is declared as another type, `email` is not received by the workflow.
    expect(Object.keys(out).sort()).toEqual(['company', VALUE_FENCE].sort());
    expect(fenceIn(out)).toEqual({ owner: PERSON, ownRoom: true, names: { company: 'text' } });
    expect(openedValues(undefined, received, PERSON, true)).toEqual({});
  });
});

describe('a workflow declares what it receives, and a condition reads only a deciding value', () => {
  const wf = (on: string, when: Record<string, unknown>) => ({
    on, types: ['general'], receives: JOIN, initial: 'a',
    states: { a: { send: { to: 'room', template: 'conversation-welcome' }, onSuccess: [{ to: 'b', when }, { to: 'b' }] }, b: { send: { to: 'room', template: 'conversation-welcome' } } },
  });

  it('a condition on a declared enum is accepted on event-received', () => {
    // The fixture's type is reached by no event, which the check says on its own; the condition and the declaration draw nothing.
    expect(eventWorkflowErrors('join', wf('event-received', { 'event:accountType': 'recruiter' })).filter((e) => /receives|accountType|condition|when/.test(e))).toEqual([]);
  });

  it('DENY: a condition on a fenced value, an undeclared value, or receives on another event is refused', () => {
    expect(eventWorkflowErrors('join', wf('event-received', { 'event:company': 'Acme' })).join(' ')).toMatch(/company/);
    expect(eventWorkflowErrors('join', wf('event-received', { 'event:other': 'x' })).join(' ')).toMatch(/other/);
    expect(eventWorkflowErrors('join', wf('person-joined', { 'event:accountType': 'recruiter' })).join(' ')).toMatch(/receives is on a workflow that runs on/);
  });

  it('the gate reads a deciding value and never a fenced one', () => {
    const values = receivedEventValues(JOIN, (n) => ({ accountType: 'recruiter', company: 'Acme' } as Record<string, string>)[n], { owner: PERSON });
    expect(receivedGateValues(JOIN, values)).toEqual({ 'event:accountType': 'recruiter' });
  });
});
