/**
 * A SEND MOVES THE STATUS AND TELLS THE VENDOR IN ONE STEP (`restatus` and `then` on a send step; integrated edition PLAN, Phase 4b
 * step 7 and section 4).
 *
 *  - `restatus`: once the send is said, the conversation's status message is said at the stage (or `keep`), from its own template, with
 *    its own mentions, under the same claimed step; its outcome never changes the step's;
 *  - `then`: once the send is said, each vendor event is sent in order through the same path a notify step takes, each tried whatever
 *    the one before it answered, the step's outcome the send's;
 *  - DENY: the validator holds each to a send step, a `restatus` to a send that is not itself a status send and not said elsewhere, and
 *    each `then` event to the rules of a notify step at the send's place: a confirmed event follows a person's press, none creates a
 *    record, and at most three.
 */
import { eventWorkflowErrors, reachesBeyondRequester, runEventWorkflow, type EventRunContext, type EventRunDeps, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { MAX_SEND_THEN } from '../../lambda/src/lib/notify-step';
import { buildSourceTable, sourceLookup } from '../../lambda/src/lib/variables';

const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c';
const RESOLVE = { connector: 'pagerduty', event: 'pagerduty.resolve', values: { incident: 'key' as const } };
const END = { connector: 'zoom', event: 'zoom.end_meeting', values: { meeting: 'key' as const } };
const NOTE = { connector: 'pagerduty', event: 'pagerduty.add_note', values: { incident: 'key' as const, milestone: { is: 'review-complete' } } };

function run(wf: EventWorkflow, o: { statusSaid?: boolean; vendor?: Record<string, 'sent' | 'refused'> } = {}) {
  const claims = new Map<string, string>();
  const sends: Array<{ template: string; status?: string; mentions: readonly string[]; step: string; values: Record<string, string> }> = [];
  const notified: string[] = [];
  const deps: EventRunDeps = {
    claimRun: async () => true,
    claimStep: async (step, outcome) => { if (claims.has(step)) return false; claims.set(step, outcome); return true; },
    mentionName: async () => 'Jordan',
    dispatchAgent: async () => true,
    send: async (s) => {
      sends.push({ template: s.template, ...(s.status ? { status: s.status } : {}), mentions: s.mentions ?? [], step: s.step, values: s.values });
      return s.status ? o.statusSaid ?? true : true;
    },
    notify: async (_step, def) => { notified.push(def.event); return o.vendor?.[def.event] ?? 'sent'; },
  };
  const ctx: EventRunContext = {
    event: 'conversation-opened', channelArn: ROOM, values: {}, roles: { lead: ['arn:lead'] },
    gate: { lookup: () => undefined, values: {}, callSite: { identitySettled: true, conversationSettled: true, subjectSettled: true } as never },
  } as never;
  return { claims, sends, notified, go: () => runEventWorkflow('w', wf, ctx, deps) };
}

const room = (send: Record<string, unknown>, before: Record<string, unknown> = {}): EventWorkflow => ({
  on: 'conversation-opened', initial: Object.keys(before)[0] ?? 'tell',
  states: { ...before, tell: { send: { template: 'incident-resolved', to: 'room', ...send }, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
} as never);

describe('restatus: the status message moves with the send', () => {
  it('is said after the send, at its stage, from its own template with its own mentions, under the same step', async () => {
    const r = run(room({ restatus: { template: 'incident-status', status: 'resolved', mention: { lead: 'participantRole:lead' } } }));
    const out = await r.go();
    expect(r.sends.map((s) => [s.template, s.status ?? null, s.step])).toEqual([['incident-resolved', null, 'tell'], ['incident-status', 'resolved', 'tell']]);
    expect(r.sends[1].mentions).toEqual(['lead']);
    expect(out.steps.find((s) => s.step === 'tell')?.outcome).toBe('posted');
  });

  it('a status not said never changes the step: the send is what the step did', async () => {
    const r = run(room({ restatus: { template: 'incident-status', status: 'keep' } }), { statusSaid: false });
    expect((await r.go()).steps.find((s) => s.step === 'tell')?.outcome).toBe('posted');
  });

  it('DENY: on a status send, on a send said elsewhere, of another shape, or with an unknown field, it is refused', () => {
    const errs = (send: Record<string, unknown>) => eventWorkflowErrors('w', room(send)).filter((e) => e.includes('restatus'));
    const lead = { lead: 'participantRole:lead' };
    expect(errs({ restatus: { template: 'incident-status', status: 'keep', mention: lead } })).toEqual([]);
    // ITS MENTIONS ARE CHECKED AS A SEND'S: a template naming the lead through no mention is refused.
    expect(errs({ restatus: { template: 'incident-status', status: 'keep' } }).join('\n')).toMatch(/only through a mention/);
    expect(errs({ status: 'open', restatus: { template: 'incident-status', status: 'keep' } }).join('\n')).toMatch(/not itself a status send/);
    expect(errs({ restatus: 'resolved' }).join('\n')).toMatch(/restatus is \{ template, status, mention\? \}/);
    expect(errs({ restatus: { template: 'incident-status', status: 'Not A Stage!' } }).join('\n')).toMatch(/restatus\.status/);
    expect(errs({ restatus: { template: 'incident-status', status: 'keep', to: 'joined' } }).join('\n')).toMatch(/restatus\.to is not a restatus field/);
  });
});

describe('then: the vendor is told with the send', () => {
  const pressed = { press: { task: { machine: 'incident_ownership', by: { participantRole: 'lead' } }, onSuccess: 'tell', onFailure: 'done' } };

  it('sends each event in order after the send, each tried whatever the one before it answered, the step the send\'s', async () => {
    const r = run(room({ then: [END, RESOLVE] }), { vendor: { 'zoom.end_meeting': 'refused' } });
    const wf = room({ then: [END, RESOLVE] });
    const out = await runEventWorkflow('w', wf, { event: 'conversation-opened', channelArn: ROOM, values: {}, gate: { lookup: () => undefined, values: {}, callSite: {} as never } } as never, {
      claimRun: async () => true, claimStep: async () => true, mentionName: async () => '', dispatchAgent: async () => true,
      send: async () => true, notify: async (_s, def) => { r.notified.push(def.event); return def.event === 'zoom.end_meeting' ? 'refused' : 'sent'; },
    } as EventRunDeps);
    expect(r.notified).toEqual(['zoom.end_meeting', 'pagerduty.resolve']);
    expect(out.steps.find((s) => s.step === 'tell')?.outcome).toBe('posted');
  });

  it('DENY: a confirmed event that does not follow a person\'s press, a creating event, an empty or longer list is refused', () => {
    const errs = (send: Record<string, unknown>, before: Record<string, unknown> = {}) => eventWorkflowErrors('w', room(send, before)).filter((e) => e.includes('then'));
    expect(errs({ then: [NOTE] })).toEqual([]);
    expect(errs({ then: [RESOLVE] }).join('\n')).toMatch(/WT83/);
    expect(errs({ then: [END, RESOLVE] }, pressed)).toEqual([]);
    expect(errs({ then: [{ connector: 'zoom', event: 'zoom.create_meeting', values: { conversation: 'conversation' } }] }).join('\n')).toMatch(/creates a record/);
    expect(errs({ then: [] }).join('\n')).toMatch(new RegExp(`1 to ${MAX_SEND_THEN}`));
    expect(errs({ then: [NOTE, NOTE, NOTE, NOTE] }).join('\n')).toMatch(new RegExp(`1 to ${MAX_SEND_THEN}`));
  });
});

// ── ADR-060 decision 7: a status rewrite and a vendor event reach past a send's addressee ───────────────────────────────────────────

describe('DENY: a step that moves the status or tells the vendor is a room step, whoever its send is to', () => {
  /** A `person-joined` welcome: a step addressed to the person who joined, gated on a fact about them. */
  const joined = (send: Record<string, unknown>, edge = false): EventWorkflow => ({
    on: 'person-joined', initial: 'start',
    states: edge
      ? {
        start: { send: { to: 'room', template: 'incident-resolved' }, onSuccess: [{ to: 'greet', when: { 'person:onboarded': true } }, { to: 'done' }], onFailure: 'done' },
        greet: { send: { to: 'joined', template: 'incident-resolved', ...send }, onSuccess: 'done', onFailure: 'done' },
        done: { disposition: 'success' },
      }
      : {
        start: { send: { to: 'joined', template: 'incident-resolved', ...send }, when: { 'person:onboarded': true }, onSuccess: 'done', onFailure: 'done' },
        done: { disposition: 'success' },
      },
  } as never);
  const personErrors = (wf: EventWorkflow) => eventWorkflowErrors('w', wf).filter((e) => /about the person|describes a person/.test(e));

  it('control: a send to the person who joined, gated on a fact about them, with nothing said past them, validates', () => {
    expect(personErrors(joined({}))).toEqual([]);
    expect(personErrors(joined({}, true))).toEqual([]);
  });

  it('a person-fact-gated step addressed to one person carries no restatus: its status move would tell the room', () => {
    const restatus = { restatus: { template: 'incident-status', status: 'acknowledged' } };
    expect(personErrors(joined(restatus)).join('\n')).toMatch(/start\.when/);
    // AN EDGE CHOOSING ON THE FACT among alternatives one of which moves the status is refused the same way.
    expect(personErrors(joined(restatus, true)).join('\n')).toMatch(/onSuccess/);
  });

  it('a person-fact-gated step addressed to one person carries no vendor events: the vendor\'s record is read by more than that person', () => {
    expect(personErrors(joined({ then: [NOTE] })).join('\n')).toMatch(/start\.when/);
    expect(personErrors(joined({ then: [NOTE] }, true)).join('\n')).toMatch(/onSuccess/);
  });

  it('at run time a fact about a person never holds on such a step: the status is not moved and the vendor is not told', async () => {
    const wf = {
      on: 'person-joined', initial: 'start',
      states: { start: { send: { to: 'joined', template: 'incident-resolved', restatus: { template: 'incident-status', status: 'acknowledged' }, then: [NOTE] }, when: { 'person:onboarded': true }, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
    } as never as EventWorkflow;
    const sends: string[] = [];
    const notified: string[] = [];
    const lookup = sourceLookup(buildSourceTable({ catalog: [], classifications: ['basic', 'standard', 'premium'] }));
    // CONTROL: the same step without them is said to the person who joined, the fact holding for them.
    const said: string[] = [];
    const deps = (into: string[], notified: string[] = []) => ({
      claimRun: async () => true, claimStep: async () => true, mentionName: async () => '', dispatchAgent: async () => true,
      send: async (s: { template: string }) => { into.push(s.template); return true; }, notify: async (_s: string, def: { event: string }) => { notified.push(def.event); return 'sent' as const; },
    }) as never as EventRunDeps;
    const ctx = {
      event: 'person-joined', channelArn: ROOM, values: {}, eventPerson: 'arn:joined', subject: 'arn:joined',
      gate: { lookup, values: { 'person:onboarded': true }, callSite: { identitySettled: true, conversationSettled: true, subjectSettled: true } },
    } as never as EventRunContext;
    const plain = { ...wf, states: { ...wf.states, start: { ...(wf.states as any).start, send: { to: 'joined', template: 'incident-resolved' } } } } as never as EventWorkflow;
    expect((await runEventWorkflow('w', plain, ctx, deps(said))).steps.find((s) => s.step === 'start')?.outcome).toBe('posted');
    expect(said).toEqual(['incident-resolved']);
    const out = await runEventWorkflow('w', wf, ctx, {
      claimRun: async () => true, claimStep: async () => true, mentionName: async () => '', dispatchAgent: async () => true,
      send: async (s) => { sends.push(s.template); return true; }, notify: async (_s, def) => { notified.push(def.event); return 'sent'; },
    } as EventRunDeps);
    expect(out.steps.find((s) => s.step === 'start')?.outcome).toBe('gated');
    expect(sends).toEqual([]);
    expect(notified).toEqual([]);
  });

  it('a private run takes no step that moves the status or tells the vendor, even one addressed to the person who asked', () => {
    const def = (send: Record<string, unknown>) => ({ send: { to: 'requester', template: 'incident-resolved', ...send } }) as never;
    const ctx = { requester: 'arn:asker', event: 'message-received', channelArn: ROOM, values: {} } as never;
    expect(reachesBeyondRequester(def({}), ctx)).toBe(false);
    expect(reachesBeyondRequester(def({ restatus: { template: 'incident-status', status: 'keep' } }), ctx)).toBe(true);
    expect(reachesBeyondRequester(def({ then: [NOTE] }), ctx)).toBe(true);
  });
});

describe('DENY: a send\'s vendor events are a step\'s own, each sent once', () => {
  it('two items naming the same event to the same connector are refused: the second would be taken for the first and never sent', () => {
    const errs = eventWorkflowErrors('w', room({ then: [NOTE, { ...NOTE, values: { incident: 'key', milestone: { is: 'review-started' } } }] })).filter((e) => e.includes('then'));
    expect(errs.join('\n')).toMatch(/then\[1\] sends pagerduty\.add_note to pagerduty again/);
    // CONTROL: two different events validate.
    expect(eventWorkflowErrors('w', room({ then: [NOTE, END] })).filter((e) => /again/.test(e))).toEqual([]);
  });

  it('a send that is not a step\'s own (an agent step\'s fallback) carries none', () => {
    const wf = {
      on: 'conversation-opened', initial: 'ask',
      states: {
        ask: { agent: { prompt: 'post-incident-review-draft', reads: 'messages', to: 'room', deadlineMs: 60_000, fallback: { send: { to: 'room', template: 'incident-resolved', then: [NOTE] } } }, onSuccess: 'done', onFailure: 'done' },
        done: { disposition: 'success' },
      },
    } as never as EventWorkflow;
    expect(eventWorkflowErrors('w', wf).join('\n')).toMatch(/then sends vendor events after a send step, on a send step/);
  });
});
