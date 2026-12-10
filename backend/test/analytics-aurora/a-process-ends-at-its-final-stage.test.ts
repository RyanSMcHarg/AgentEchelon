/**
 * A PROCESS ENDS AT ITS FINAL STAGE, AND IS READ FROM ITS START (DESIGN-PROCESSES section 6).
 *
 * What it proves:
 *  - THE FINAL STAGE IS DECLARED. A `processes` entry may name the step that ends it, which must be a step of one of its own
 *    linked workflows; anything else is refused with a coded reason the console says. The stage rides the process's first run
 *    and its run-end fact, so the archive says when the process is done without reading a version.
 *  - A PROCESS BETWEEN ITS WORKFLOWS IS OPEN. With every run so far ended but none at the final stage (an incident whose triage
 *    ended and whose room has not opened yet), the process has not ended. Without a final stage, every run ended is the end,
 *    as before, and with one, every run must still have ended (O31: both tracks of an incident).
 *  - THE WINDOW HOLDS THE PROCESSES THAT STARTED IN IT, each read through to now: a process that said something before the
 *    window is left to the window it started in, found through the metadata index, and a process that ends after the window's
 *    end is read to its end, so none is measured over only part of its life.
 *  - EVERY PASS OF A STEP IS KEPT: a run that loops back to a step begins a second pass there.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { versionProcessesErrors, runProcessOf, PROCESS_REFUSALS, type VersionProcess } from '../../lambda/src/lib/event-workflow';
import { processEditionOf, startedProcess } from '../../lambda/src/lib/process-start';
import { processFactFields } from '../../lambda/src/lib/router/process-facts';
import { processRunOf } from '../../lambda/src/lib/analytics-metadata';
import { stepCosts } from '../../lambda/src/analytics-aurora/analytics-query';

const src = readFileSync(resolve(__dirname, '../../lambda/src/analytics-aurora/analytics-query.ts'), 'utf8');
const cte = src.slice(src.indexOf('const PROCESS_RUNS_CTE'), src.indexOf('async function getProcessRuns(')).replace(/\s+/g, ' ');
const fn = src.slice(src.indexOf('async function getProcessRuns('), src.indexOf('export function processGroupRows(')).replace(/\s+/g, ' ');
const en = JSON.parse(readFileSync(resolve(__dirname, '../../../frontend/packages/shared/src/locales/en.json'), 'utf8'));

const workflows = {
  triage: { on: 'event-received', types: ['general'], initial: 'look', states: { look: { label: 'Triage' }, done: { disposition: 'success' } } },
  room: { on: 'event-received', types: ['general'], initial: 'work', states: { work: { label: 'Work' }, review: { label: 'Review' }, closed: { disposition: 'success' } } },
  other: { on: 'event-received', types: ['general'], initial: 'x', states: { x: { disposition: 'success' } } },
};
const incident = (finalStage?: unknown): VersionProcess => ({ label: 'Incident', workflows: ['triage', 'room'], ...(finalStage ? { finalStage } : {}) } as VersionProcess);
const codes = (p: VersionProcess) => versionProcessesErrors({ incident: p }, workflows).map((e) => e.split(': ')[1]);

describe('the final stage is declared', () => {
  it('as a step of one of the process\'s linked workflows', () => {
    expect(codes(incident({ workflow: 'room', step: 'review' }))).toEqual([]);
  });

  it.each([
    ['a workflow the process does not link', { workflow: 'other', step: 'x' }],
    ['a step its workflow does not declare', { workflow: 'room', step: 'nowhere' }],
    ['a key beside the two', { workflow: 'room', step: 'review', note: 'x' }],
    ['not an object', 'room.review'],
  ])('DENY: %s is refused', (_why, finalStage) => {
    expect(codes(incident(finalStage))).toEqual(['PROCESS_FINAL_STAGE']);
  });

  it('the refusal is a code the console says from its locale bundle', () => {
    expect(PROCESS_REFUSALS).toContain('PROCESS_FINAL_STAGE');
    expect(JSON.stringify(en)).toContain('"PROCESS_FINAL_STAGE"');
  });

  it('changing it is a new edition, since it changes what the process measures', () => {
    expect(processEditionOf(incident({ workflow: 'room', step: 'review' }))).not.toBe(processEditionOf(incident({ workflow: 'room', step: 'closed' })));
  });
});

describe('the final stage rides the process\'s records', () => {
  const proc = startedProcess({ incident: incident({ workflow: 'room', step: 'review' }) }, 'triage', 'event-received#k#ops-premium')!;

  it('the run that starts the process carries it', () => {
    expect(proc.finalStage).toEqual({ workflow: 'room', step: 'review' });
  });

  it('every record of the run keeps it: the run\'s own, its messages\' out-of-band record and its run-end fact', () => {
    expect(runProcessOf(JSON.parse(JSON.stringify(proc)))?.finalStage).toEqual({ workflow: 'room', step: 'review' });
    expect(processRunOf(proc).finalStage).toEqual({ workflow: 'room', step: 'review' });
    expect(processFactFields(proc).finalStage).toEqual({ workflow: 'room', step: 'review' });
  });

  it('DENY: a record whose stage has no shape keeps none', () => {
    expect(runProcessOf({ ...proc, finalStage: { workflow: 'Room!', step: 'review' } })?.finalStage).toBeUndefined();
    expect(runProcessOf({ ...proc, finalStage: 'room.review' })?.finalStage).toBeUndefined();
  });

  it('a process that declares none starts runs that carry none', () => {
    expect(startedProcess({ incident: incident() }, 'triage', 'k')?.finalStage).toBeUndefined();
  });
});

describe('a process between its workflows is open', () => {
  it('reads the final stage from the run\'s record and its run-end fact', () => {
    expect(cte).toContain("MAX(m.metadata->'processRun'->'finalStage'->>'step') AS final_step");
    expect(cte).toContain("f.metadata->'finalStage'->>'step' AS final_step");
  });

  it('a run ended the process where it is of the final workflow, reached the final step, and ended, or reopened the process and ended', () => {
    expect(cte).toContain('WHERE pf.final_step IS NOT NULL AND r.ended_at IS NOT NULL AND ((r.workflow = pf.final_workflow');
    expect(cte).toContain("AND (r.steps @> jsonb_build_array(jsonb_build_object('step', pf.final_step)) OR pf.final_step = ANY(r.steps_said))) OR r.reopen)");
  });

  it("the final stage is one run's pair, and the end is decided over every run whichever assistant's view is read", () => {
    expect(cte).toContain('SELECT DISTINCT ON (process_id) process_id, final_workflow, final_step FROM all_runs WHERE final_step IS NOT NULL ORDER BY process_id, started_at, run_key');
    expect(cte).toContain('runs AS ( SELECT * FROM all_runs a WHERE $3::varchar IS NULL OR a.assistant = $3 )');
    expect(cte).toContain('FROM all_runs r LEFT JOIN proc_final pf ON pf.process_id = r.process_id WHERE r.process_id IN (SELECT process_id FROM runs) GROUP BY r.process_id');
    const runsRead = cte.slice(cte.indexOf('msg_runs AS'), cte.indexOf('all_runs AS'));
    expect(runsRead).not.toContain('$3');
  });

  it('a run that reopened the process is read from its record and its run-end fact', () => {
    expect(cte).toContain("BOOL_OR(m.metadata->'processRun'->>'reopen' = 'true') AS reopen");
    expect(cte).toContain("f.metadata->>'reopen' = 'true' AS reopen");
  });

  it('every run must have ended, and where a final stage is declared a run must have ended there', () => {
    expect(cte).toContain('BOOL_AND(r.ended_at IS NOT NULL) AND (MAX(pf.final_step) IS NULL OR EXISTS (SELECT 1 FROM finals f WHERE f.process_id = r.process_id)) AS all_ended');
  });

  it("its end is the final stage's run's end where it declares one, so a run that joins after it never moves the end", () => {
    expect(cte).toContain('THEN COALESCE((SELECT MAX(f.ended_at) FROM finals f WHERE f.process_id = r.process_id), MAX(r.ended_at)) END AS ended_at');
  });

  it('the drill reads the process\'s end as the list decides it', () => {
    expect(fn).toContain('p.all_ended AS process_ended, p.ended_at AS process_ended_at');
  });
});

describe('the window holds the processes that started in it', () => {
  it('a process that said something before the window is left out, found through the metadata index', () => {
    expect(cte).toContain("b.metadata @> jsonb_build_object('processRun', jsonb_build_object('processId', s.process_id))");
    expect(cte).toContain("b.event_type = 'AE_RUN_ENDED' AND b.metadata @> jsonb_build_object('processId', s.process_id)");
  });

  it("a process is read through to now: its messages are read over the read range, the window's start to now, never cut at the window's end", () => {
    expect(fn).toContain('const readRange = `[${new Date(win.startMs).toISOString()},${new Date(Number.isFinite(win.endMs) ? Math.max(Date.now(), win.endMs) : Date.now()).toISOString()})`;');
    expect(fn).toContain('params.processId || null, readRange];');
    const runsRead = cte.slice(cte.indexOf('msg_runs AS ('), cte.indexOf('runs AS ( SELECT COALESCE('));
    expect(runsRead).toContain('IN (SELECT process_id FROM started)');
    expect(runsRead).toContain('m.created_at >= lower($7::tstzrange) AND m.created_at < upper($7::tstzrange)');
    expect(runsRead).toContain('f.created_at >= lower($7::tstzrange) AND f.created_at < upper($7::tstzrange)');
    expect(runsRead).not.toContain('upper($1::tstzrange)');
    const stepsRead = fn.slice(fn.indexOf('step_msgs AS MATERIALIZED'), fn.indexOf('step_fan_outs AS MATERIALIZED'));
    expect(stepsRead).toContain('s.created_at >= lower($7::tstzrange) AND s.created_at < upper($7::tstzrange)');
    expect(stepsRead).not.toContain('upper($1::tstzrange)');
  });
});

describe("a process's cost holds every turn its runs spent", () => {
  it('a run turn that named no step is priced under the empty step, which no stage is', () => {
    expect(fn).toContain('WHERE c.run_key IN (SELECT run_key FROM runs) GROUP BY c.run_key, c.step, c.model');
    const rows = stepCosts([{ step: null, assistant: 'ops-premium', model: 'us.anthropic.claude-sonnet-4-6', tokensIn: 1000, tokensOut: 100 }]);
    expect(rows).toEqual([expect.objectContaining({ step: '', unpriced: 0 })]);
    expect(rows[0].usd).toBeGreaterThan(0);
  });
});

describe('the incident joins its alarm watch and its reopen', () => {
  it('the client edition joins the watch into incident response, and the integrated edition, which has no alarm watch, joins its reopen', async () => {
    const { opsIncidentProcess } = await import('../../../demo/portable-assistants/ops-assistant-manifest');
    const { integratedOpsIncidentProcess } = await import('../../../demo/portable-assistants/integrated/integrated-workflows');
    expect(opsIncidentProcess()['incident-response'].joins).toEqual(['incident-watch']);
    expect(opsIncidentProcess()['incident-response'].finalStage).toEqual({ workflow: 'ops-room', step: 'review' });
    // THE INTEGRATED EDITION DECLARES ITS OWN REOPEN, which joins the incident it reopens; the client edition declares none.
    expect(integratedOpsIncidentProcess()['incident-response'].joins).toEqual(['incident-reopened']);
  });

  it('a process manifest requires the workflows it joins as well as those it links', async () => {
    const { processRequirementsOf } = await import('../../lambda/src/lib/process-manifest');
    const req = processRequirementsOf({ workflows: ['triage'], joins: ['watch'] }, { triage: workflows.triage, watch: workflows.room } as never);
    expect(req.workflows).toEqual(['triage', 'watch']);
  });
});

describe('a process succeeded only where its final stage did', () => {
  it('every run succeeded and no run ended its final stage on a deadline or a failure', () => {
    expect(cte).toContain("AND (st->>'outcome' = 'task:deadline' OR st->>'outcome' LIKE 'task:failure:%')) AS all_succeeded");
    expect(fn).toContain('p.all_ended AND p.all_succeeded AS process_succeeded');
  });
});

describe('a step the run went on beside is timed to its settlement', () => {
  it("reads each step's last message and its task's terminal settlement, once per run and step", () => {
    expect(cte + fn).toContain("WHERE t.event_type = 'AE_TASK_SETTLED' AND t.metadata->>'terminal' IS NOT NULL AND t.metadata ? 'step'");
    expect(cte + fn).toContain('SELECT s.run_key, s.step, MAX(s.at) AS last_at, MIN(x.settled_at) AS settled_at');
  });
});
