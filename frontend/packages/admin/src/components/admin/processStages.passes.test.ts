/**
 * EVERY PASS OF A STAGE, COUNTED PER PROCESS, AND A PROCESS ENDS WHERE THE SERVER SAYS (DESIGN-PROCESSES section 6).
 *
 * What it proves: a run that comes back to a stage makes a second pass of it, timed in that stage and not folded into the first
 * or charged to the stage it went through between; an unlabeled step between two messages of one stage is that stage's own, so
 * it is one pass; a process's time in a stage is the sum of its passes; "reached" counts processes, so a stage two runs of one
 * process took counts once; and a process's end is the server's decision where the runs carry it, so a process whose every run
 * so far has ended but that has not reached its final stage is open.
 */
import { describe, expect, it } from 'vitest';
import { endToEnd, processShapeOf, runStages, stageOfSpans, stageSummary, type ProcessShape, type StageRun } from './processStages';

const M = 60_000;
const T0 = Date.parse('2026-11-16T09:00:00Z');
const at = (m: number) => T0 + m * M;
const shape: ProcessShape = {
  workflows: ['room'],
  steps: { room: [{ step: 'work', label: 'Work' }, { step: 'review', label: 'Review' }, { step: 'tell' }] },
};

describe('a loop is every pass', () => {
  const looped: StageRun = {
    process_id: 'p1', workflow: 'room', started_at: at(0), ended_at: at(100),
    // work, sent back from review, worked again, reviewed again.
    step_times: [{ step: 'work', at: at(0) }, { step: 'review', at: at(20) }, { step: 'work', at: at(30) }, { step: 'review', at: at(70) }],
  };

  it('each return to a stage is its own pass, ending where the next stage began', () => {
    expect(runStages(looped, shape).map((s) => [s.step, s.ms! / M])).toEqual([['work', 20], ['review', 10], ['work', 40], ['review', 30]]);
  });

  it('a process\'s time in a stage is its passes summed', () => {
    const spans = runStages(looped, shape);
    expect(stageOfSpans(spans, { workflow: 'room', step: 'work' })).toEqual(expect.objectContaining({ ms: 60 * M, passes: 2, start: at(0) }));
    expect(stageOfSpans(spans, { workflow: 'room', step: 'review' })).toEqual(expect.objectContaining({ ms: 40 * M, passes: 2 }));
  });

  it('an unlabeled step between two messages of one stage leaves it one pass', () => {
    const run: StageRun = { process_id: 'p', workflow: 'room', started_at: at(0), ended_at: at(30), step_times: [{ step: 'work', at: at(0) }, { step: 'tell', at: at(5) }, { step: 'work', at: at(8) }, { step: 'review', at: at(20) }] };
    expect(runStages(run, shape).map((s) => [s.step, s.ms! / M])).toEqual([['work', 20], ['review', 10]]);
  });

  it('a stage whose latest pass is still open is open', () => {
    const run: StageRun = { ...looped, ended_at: null };
    expect(stageOfSpans(runStages(run, shape), { workflow: 'room', step: 'review' })).toEqual(expect.objectContaining({ end: null, ms: null, passes: 2 }));
  });

  it('the summary counts processes and passes, and times each process\'s passes together', () => {
    const once: StageRun = { process_id: 'p2', workflow: 'room', started_at: at(0), ended_at: at(50), step_times: [{ step: 'work', at: at(0) }, { step: 'review', at: at(10) }] };
    const work = stageSummary([looped, once], shape).find((s) => s.step === 'work')!;
    expect(work).toEqual(expect.objectContaining({ reached: 2, passes: 3, timed: 2 }));
    expect([work.p50_ms! / M]).toEqual([(60 + 10) / 2]);
  });
});

describe('"reached" counts processes', () => {
  it('a stage two runs of one process took counts once', () => {
    const a: StageRun = { process_id: 'p', workflow: 'room', started_at: at(0), ended_at: at(10), step_times: [{ step: 'work', at: at(0) }] };
    const b: StageRun = { process_id: 'p', workflow: 'room', started_at: at(20), ended_at: at(30), step_times: [{ step: 'work', at: at(20) }] };
    expect(stageSummary([a, b], shape).find((s) => s.step === 'work')).toEqual(expect.objectContaining({ reached: 1, passes: 2, p50_ms: 20 * M }));
  });
});

describe('a process ends where the server says', () => {
  const run = (over: Partial<StageRun>): StageRun => ({ process_id: 'p', workflow: 'room', started_at: at(0), ended_at: at(10), ...over });

  it('every run ended but the final stage not reached: open', () => {
    expect(endToEnd([run({ process_ended: false, process_ended_at: null })])).toEqual({ start: at(0), end: null, ms: null });
  });

  it('ended at the final stage: its end is the server\'s', () => {
    expect(endToEnd([run({ process_ended: true, process_ended_at: at(90) })]).ms).toBe(90 * M);
  });

  it('runs that carry no decision end when every run has', () => {
    expect(endToEnd([run({}), run({ started_at: at(5), ended_at: at(40) })]).ms).toBe(40 * M);
    expect(endToEnd([run({}), run({ ended_at: null })]).ms).toBeNull();
  });
});

describe('the version names the final stage', () => {
  it('read with the process\'s shape', () => {
    const body = {
      eventWorkflows: { room: { on: 'event-received', types: ['general'], initial: 'work', states: { work: { label: 'Work' }, review: { label: 'Review' } } } },
      processes: { p: { label: 'P', workflows: ['room'], finalStage: { workflow: 'room', step: 'review' } } },
    };
    expect(processShapeOf(body, 'p')?.finalStage).toEqual({ workflow: 'room', step: 'review' });
  });
});
