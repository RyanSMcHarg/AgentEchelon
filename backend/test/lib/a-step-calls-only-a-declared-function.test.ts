/**
 * A STEP CALLS ONLY A DECLARED FUNCTION (DESIGN-EVENT-TARGETS section 14.3, WT138).
 *
 * A workflow's `action: { function }` step invokes one of the deployment's own functions, with no model call. What it proves:
 *  - the call sends only the arguments the deployment declares, each bound by the step and checked by type, beside the
 *    conversation, the person and the run's key; its answer adds only the fields both declarations name alike, fenced by type;
 *  - the run goes on by the answer: a condition reads a deciding field as `action:<name>`;
 *  - DENY: an undeclared function, an error, a timeout, an answer that is not an object, and an answer field outside the
 *    declarations each take the failure edge or are dropped; a private run calls nothing; a step is refused at version save when
 *    it binds an argument to anything but a run value or a fixed value, or names an answer the event's values also take.
 */
import { callDeclaredFunction, declaredFunctions, functionArguments } from '../../lambda/src/lib/router/workflow-functions';
import { VALUE_FENCE, fenceIn, receivedEventValues } from '../../lambda/src/lib/event-values';
import {
  eventWorkflowErrors, runEventWorkflow, type EventRunContext, type EventRunDeps, type EventWorkflow, type FunctionAction,
} from '../../lambda/src/lib/event-workflow';
import { WORKFLOW_FUNCTIONS_PARAMETER_ENV, functionsFor, workflowFunctionsErrors } from '../../lib/config/workflow-functions';

const OWNER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/owner';
const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1';
const CHECK = {
  arn: 'arn:aws:lambda:us-east-1:111122223333:function:host-check-job',
  classifications: ['standard'],
  args: { url: { type: 'url' as const } },
  answer: { valid: { type: 'boolean' as const }, position: { type: 'text' as const }, company: { type: 'text' as const } },
  timeoutSeconds: 5,
};
const env = { [WORKFLOW_FUNCTIONS_PARAMETER_ENV]: '/ae/assistant/standard/workflow-functions' } as NodeJS.ProcessEnv;
const read = async () => JSON.stringify({ 'check-job-description': CHECK });
const ACTION: FunctionAction = {
  function: 'check-job-description',
  args: { url: 'event:jobUrl', extra: 'value:never sent' },
  answer: { valid: { type: 'boolean' }, position: { type: 'text' } },
};
const runValues = () => ({
  ...receivedEventValues({ jobUrl: { type: 'url' }, accountType: { type: 'enum', values: ['recruiter', 'general'] } },
    (n) => ({ jobUrl: 'https://jobs.example.com/1', accountType: 'recruiter' } as Record<string, string>)[n], { owner: OWNER, ownRoom: true }),
  label: 'Ada',
});

describe('the call', () => {
  it('sends only the declared arguments, checked, beside the conversation, the person and the run\'s key', async () => {
    const invoke = jest.fn(async () => ({ payload: JSON.stringify({ valid: true, position: 'Staff Engineer', company: 'Acme', grants: 'premium' }) }));
    const out = await callDeclaredFunction({ step: 'check', action: ACTION, values: runValues(), channelArn: ROOM, person: OWNER, runKey: 'rk' }, { invoke, env, read });
    const [arn, payload, timeoutMs] = invoke.mock.calls[0] as unknown as [string, string, number];
    expect(arn).toBe(CHECK.arn);
    expect(timeoutMs).toBe(5000);
    expect(JSON.parse(payload)).toEqual({ function: 'check-job-description', args: { url: 'https://jobs.example.com/1' }, conversation: ROOM, person: OWNER, runKey: 'rk' });
    expect(out).not.toBe('failed');
    const values = (out as { values: Record<string, string> }).values;
    // `company` is the deployment's and not the step's, `grants` is nobody's: neither is kept.
    expect(values).toMatchObject({ valid: 'true', position: 'Staff Engineer', label: 'Ada' });
    expect(values).not.toHaveProperty('company');
    expect(values).not.toHaveProperty('grants');
    expect(fenceIn(values)).toEqual({ owner: OWNER, ownRoom: true, names: { jobUrl: 'url', position: 'text' } });
  });

  it('DENY: an argument outside its type is not sent', () => {
    const values = { ...runValues(), jobUrl: 'http://insecure.example.com' };
    expect(functionArguments(CHECK, ACTION, values)).toEqual({});
  });

  it('DENY: an undeclared function, an error, a timeout, and an answer that is not an object each fail', async () => {
    const call = (invoke: never, e = env) => callDeclaredFunction({ step: 's', action: ACTION, values: runValues(), channelArn: ROOM, runKey: 'rk' }, { invoke, env: e, read });
    expect(await call((async () => ({ payload: '{}' })) as never, {} as NodeJS.ProcessEnv)).toBe('failed');
    expect(await call((async () => ({ functionError: 'Unhandled' })) as never)).toBe('failed');
    expect(await call((async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }) as never)).toBe('failed');
    expect(await call((async () => ({ payload: '[1,2]' })) as never)).toBe('failed');
    expect(await call((async () => ({ payload: 'not json' })) as never)).toBe('failed');
  });

  it('reads its declarations from its own parameter once, and reads again after a read that failed', async () => {
    const own = { [WORKFLOW_FUNCTIONS_PARAMETER_ENV]: '/ae/assistant/standard/workflow-functions-reread' } as NodeJS.ProcessEnv;
    const failing = jest.fn(async () => { throw new Error('throttled'); });
    expect(await declaredFunctions(own, failing)).toEqual({});
    const reads = jest.fn(read);
    expect(Object.keys(await declaredFunctions(own, reads))).toEqual(['check-job-description']);
    await declaredFunctions(own, reads);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledWith('/ae/assistant/standard/workflow-functions-reread');
  });

  it('DENY: a fence that does not parse sends no value a form supplied', () => {
    expect(functionArguments(CHECK, ACTION, { ...runValues(), [VALUE_FENCE]: '{broken' })).toEqual({});
  });
});

describe('the run goes on by the answer', () => {
  const wf: EventWorkflow = {
    on: 'event-received', initial: 'check',
    states: {
      check: { action: ACTION, onSuccess: [{ to: 'recruiter', when: { 'action:valid': true } }, { to: 'general' }], onFailure: 'general' },
      recruiter: { send: { to: 'room', template: 'conversation-welcome' } },
      general: { send: { to: 'room', template: 'conversation-welcome' } },
    },
  };
  const run = async (callFunction: EventRunDeps['callFunction'], privateRun = false) => {
    const sent: string[] = [];
    const claims = new Set<string>();
    const deps: EventRunDeps = {
      claimRun: async () => true, claimStep: async (s) => (claims.has(s) ? false : (claims.add(s), true)), mentionName: async () => '',
      dispatchAgent: async () => true, send: async ({ step }) => { sent.push(step); return true; }, openTask: async () => 'opened', callFunction,
    } as EventRunDeps;
    const ctx: EventRunContext = {
      event: 'event-received', channelArn: ROOM, values: runValues(), ...(privateRun ? { privateRun: true, requester: OWNER } : {}),
      gate: { lookup: () => undefined, values: {}, callSite: { identitySettled: true, conversationSettled: true, subjectSettled: true } as never },
    };
    await runEventWorkflow('join', wf, ctx, deps);
    return sent;
  };

  it('a deciding answer picks the edge', async () => {
    expect(await run(async (_s, _d, values) => ({ values: { ...values, valid: 'true' } }))).toEqual(['recruiter']);
    expect(await run(async (_s, _d, values) => ({ values: { ...values, valid: 'false' } }))).toEqual(['general']);
  });

  it('DENY: a failed call takes the failure edge, and a private run calls nothing', async () => {
    expect(await run(async () => 'failed')).toEqual(['general']);
    const called = jest.fn(async () => 'failed' as const);
    await run(called, true);
    expect(called).not.toHaveBeenCalled();
  });
});

describe('the declarations', () => {
  it('a step binds arguments to run values or fixed values, and its answers are read as action:<name>', () => {
    const ok = { on: 'event-received', initial: 'a', states: { a: { action: ACTION, onSuccess: [{ to: 'b', when: { 'action:valid': true } }, { to: 'b' }] }, b: { send: { to: 'room', template: 'conversation-welcome' } } } };
    expect(eventWorkflowErrors('w', ok).filter((e) => /action|valid|args|answer/.test(e))).toEqual([]);
  });

  it('DENY: an argument bound elsewhere, a condition on a fenced answer, or an answer named like a received value is refused', () => {
    const wf = (action: unknown, when: Record<string, unknown>, receives?: unknown) => ({
      on: 'event-received', initial: 'a', ...(receives ? { receives } : {}),
      states: { a: { action, onSuccess: [{ to: 'b', when }, { to: 'b' }] }, b: { send: { to: 'room', template: 'conversation-welcome' } } },
    });
    expect(eventWorkflowErrors('w', wf({ ...ACTION, args: { url: 'person:email' } }, { 'action:valid': true })).join(' ')).toMatch(/args\.url/);
    expect(eventWorkflowErrors('w', wf(ACTION, { 'action:position': 'x' })).join(' ')).toMatch(/position/);
    expect(eventWorkflowErrors('w', wf(ACTION, { 'action:valid': true }, { valid: { type: 'boolean' } })).join(' ')).toMatch(/both a value the event carries and a function's answer/);
  });

  it('the deployment declares each function once, for its classifications, in its own account and Region', () => {
    const ctx = { classifications: ['standard', 'premium'], account: '111122223333', region: 'us-east-1' };
    expect(workflowFunctionsErrors({ 'check-job-description': CHECK }, ctx)).toEqual([]);
    expect(functionsFor({ 'check-job-description': CHECK }, 'premium')).toEqual({});
  });

  it('DENY: another account, another Region, an undeclared classification, a long timeout, or an unknown field is refused at synth', () => {
    const ctx = { classifications: ['standard'], account: '111122223333', region: 'us-east-1' };
    const err = (f: Record<string, unknown>) => workflowFunctionsErrors({ 'check-job-description': { ...CHECK, ...f } }, ctx).join(' ');
    expect(err({ arn: 'arn:aws:lambda:us-east-1:444455556666:function:x' })).toMatch(/another account/);
    expect(err({ arn: 'arn:aws:lambda:eu-west-1:111122223333:function:x' })).toMatch(/Region/);
    expect(err({ classifications: ['secret'] })).toMatch(/classifications/);
    expect(err({ timeoutSeconds: 60 })).toMatch(/timeoutSeconds/);
    expect(err({ grants: 'premium' })).toMatch(/not a field/);
    // A platform function of this deployment, by either of its prefixes, is never a workflow's.
    const own = workflowFunctionsErrors({ 'check-job-description': { ...CHECK, arn: 'arn:aws:lambda:us-east-1:111122223333:function:AgentEchelon-Scheduler' } }, { ...ctx, ownPrefixes: ['AgentEchelon', 'agent-echelon'] }).join(' ');
    expect(own).toMatch(/own platform functions/);
    expect(workflowFunctionsErrors({ 'check-job-description': CHECK }, { ...ctx, ownPrefixes: ['AgentEchelon', 'agent-echelon'] })).toEqual([]);
    expect(err({ arn: 'arn:aws:iam::111122223333:role/x' })).toMatch(/Lambda function's ARN/);
  });
});
