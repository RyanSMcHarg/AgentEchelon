/**
 * EACH ROUTER FUNCTION REACHES ONLY ITS OWN MODULES (DESIGN-ROUTER-DECOMPOSITION section 6).
 *
 * A function deployed with fewer grants and settings than its code can reach is safe only where a test proves the code cannot
 * reach the rest. The router is three functions per classification: turns (`router-agent-handler.ts`, deployed as
 * `AgentHandler`), workflows (`router-workflows.ts`) and notices (`router-notices-entry.ts`). This reads each entry's import
 * graph and holds:
 *
 * - the turns function reaches no workflow engine, and no module that runs a workflow: a turn hands that work to the workflows
 *   function (`lib/router/turn-handoff.ts`), so the turn role need not hold a workflow's grants;
 * - the notices function reaches neither a turn nor a workflow;
 * - every environment name a function reads is set on that function by the stack (`the-router-functions-are-deployed-apart`).
 *
 * WHY A MODULE LIST AND NOT A COUNT ALONE: a count says the graph grew; the list says what a function can now run. Each list is
 * what must never be reached, so a module added to the router lands on the right side without editing this test, and one that
 * pulls a workflow back into a turn fails here by name, with the chain that reached it.
 */
import { reachableModules } from './helpers/import-graph';

const TURNS = 'lambda/src/router-agent-handler.ts';
const WORKFLOWS = 'lambda/src/router-workflows.ts';
const NOTICES = 'lambda/src/router-notices-entry.ts';

/** The modules that run a workflow, or answer an event one runs on: the workflows function's alone. */
const RUNS_A_WORKFLOW = [
  'lambda/src/lib/router/workflow-engine.ts',
  'lambda/src/lib/router/workflow-runs.ts',
  'lambda/src/lib/router/workflow-sends.ts',
  'lambda/src/lib/router/turn-handoff-runs.ts',
  'lambda/src/lib/router/watch-events.ts',
  'lambda/src/lib/router/person-events.ts',
  'lambda/src/lib/router/visit-events.ts',
  'lambda/src/lib/router/invitations.ts',
  'lambda/src/lib/router/alarms.ts',
  'lambda/src/lib/router/deadlines.ts',
  'lambda/src/lib/router/meetings.ts',
  'lambda/src/lib/router/meeting-answers.ts',
  'lambda/src/lib/router/subject-offers.ts',
  'lambda/src/lib/router/turn-exits.ts',
  'lambda/src/lib/telephony/call-records.ts',
];

/** A model turn's own modules: the turns function's alone. */
const RUNS_A_TURN = [
  'lambda/src/lib/router/run-turn.ts',
  'lambda/src/lib/router/turn-replies.ts',
  'lambda/src/lib/router/duel.ts',
  'lambda/src/lib/router/task-pickup.ts',
];

describe('each router function reaches only its own modules', () => {
  const turns = reachableModules(TURNS);
  const workflows = reachableModules(WORKFLOWS);
  const notices = reachableModules(NOTICES);

  it('the turns function reaches no module that runs a workflow', () => {
    expect(RUNS_A_WORKFLOW.filter((m) => turns.has(m))).toEqual([]);
  });

  it('the turns function reaches the hand-off, and the workflows function the hand-off\'s runs', () => {
    expect(turns.has('lambda/src/lib/router/turn-handoff.ts')).toBe(true);
    expect(workflows.has('lambda/src/lib/router/turn-handoff-runs.ts')).toBe(true);
  });

  it('the notices function reaches neither a turn nor a workflow', () => {
    expect([...RUNS_A_WORKFLOW, ...RUNS_A_TURN].filter((m) => notices.has(m))).toEqual([]);
  });

  it('the workflows function runs no model turn', () => {
    expect(RUNS_A_TURN.filter((m) => workflows.has(m))).toEqual([]);
  });

  it('every module the lists name exists, so a renamed one cannot pass by being absent', () => {
    const all = reachableModules(WORKFLOWS);
    for (const m of [...reachableModules(TURNS)]) all.add(m);
    expect([...RUNS_A_WORKFLOW, ...RUNS_A_TURN].filter((m) => !all.has(m))).toEqual([]);
  });

  it('each function is smaller than the one router it replaced (299 modules when it was one)', () => {
    expect(turns.size).toBeLessThan(250);
    expect(notices.size).toBeLessThan(180);
  });
});
