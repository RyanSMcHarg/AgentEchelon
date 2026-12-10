/**
 * A FANNED-OUT STAGE SHOWS ITS COMPUTE BESIDE ITS TIME, AND ITS LEAVES (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 8.1).
 *
 * What it proves, in the console's own English: a stage whose step fanned out shows its compute under its time and its leaf
 * count under its cost, flags how many of its collations were partial, and explains them in one help line; a stage that
 * fanned out with every leaf completed raises no partial flag; and a stage with no fan-out reads exactly as it always has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ProcessesPanel from './ProcessesPanel';
import { TRIAGE_FIRST_WORKFLOWS } from './__tests__/processChainFixture';

const svc = vi.hoisted(() => ({ queryAnalytics: vi.fn(), listProfiles: vi.fn(), exportProfile: vi.fn() }));
vi.mock('../../services/analyticsService', () => ({ queryAnalytics: svc.queryAnalytics }));
vi.mock('../../services/profileService', () => ({ listProfiles: svc.listProfiles, exportProfile: svc.exportProfile }));

const M = 60_000;
const T0 = Date.parse('2026-11-16T09:00:00Z');
const at = (m: number) => T0 + m * M;
const team = {
  dimension: 'run', process: 'incident-response', process_id: 'a1b2c3d4e5f6', process_edition: 'ed1', workflow: 'incident-triage', owner_team: 'ops',
  disposition: 'success', started_at: at(0), ended_at: at(60), process_started_at: at(0),
  steps: [{ step: 'triage', outcome: 'task:success:acknowledged' }],
  step_times: [{ step: 'triage', at: at(0) }],
  step_costs: [{ step: 'triage', assistant: 'ops-premium', usd: null, unpriced: 0 }],
  step_fan_outs: [],
};
const room = (fanOuts: unknown[]) => ({
  ...team, workflow: 'ops-room', started_at: at(5), ended_at: at(120),
  steps: [{ step: 'review', outcome: 'task:success:acknowledged' }],
  step_costs: [{ step: 'first-look', assistant: 'ops-assistant', usd: 0.05, unpriced: 0 }],
  step_times: [{ step: 'lead-task', at: at(6) }, { step: 'first-look', at: at(8) }, { step: 'resolved', at: at(60) }, { step: 'review', at: at(100) }],
  step_fan_outs: fanOuts,
});
const respond = (fanOuts: unknown[]) => svc.queryAnalytics.mockResolvedValue({ data: [
  { dimension: 'process', process: 'incident-response', runs: 1, ended: 1, succeeded: 1, p50_ms: 120 * M, p95_ms: 120 * M },
  team, room(fanOuts),
] });

beforeEach(() => {
  vi.clearAllMocks();
  svc.listProfiles.mockResolvedValue([{ profileName: 'ops-premium', activeProcesses: { 'incident-response': { label: 'Incident response', edition: 'ed1' } } }]);
  svc.exportProfile.mockResolvedValue({ body: {
    eventWorkflows: { 'incident-triage': TRIAGE_FIRST_WORKFLOWS['incident-triage'], 'ops-room': TRIAGE_FIRST_WORKFLOWS['ops-room'] },
    processes: { 'incident-response': { label: 'Incident response', workflows: ['incident-triage', 'ops-room'] } },
  } });
});
afterEach(() => cleanup());

const openProcess = async () => { fireEvent.click(await screen.findByTestId('process-pick-incident-response')); };

describe('a stage that fanned out', () => {
  it('shows its compute beside its time, its leaves beside its cost, its partial collations, and one help line', async () => {
    respond([{ step: 'first-look', fanOuts: 1, leaves: 3, statuses: { completed: 2, partial: 0, failed: 1 }, partialCollations: 1, computeMs: 4 * M }]);
    render(<ProcessesPanel dateRange={undefined} />);
    await openProcess();
    expect((await screen.findByTestId('process-stage-compute-ops-room-first-look')).textContent).toBe('Compute 4m');
    expect(screen.getByTestId('process-stage-leaves-ops-room-first-look').textContent).toBe('3 leaves');
    expect(screen.getByTestId('process-stage-partial-ops-room-first-look').textContent).toBe('1 partial');
    expect(screen.getByTestId('process-stage-cost-ops-room-first-look').textContent).toBe('$0.053 leaves1 partial');
    expect(screen.getByTestId('process-stage-fan-out-help').textContent).toContain('compute per run');
  });

  it('with every leaf completed raises no partial flag', async () => {
    respond([{ step: 'first-look', fanOuts: 1, leaves: 1, statuses: { completed: 1, partial: 0, failed: 0 }, partialCollations: 0, computeMs: 30_000 }]);
    render(<ProcessesPanel dateRange={undefined} />);
    await openProcess();
    expect((await screen.findByTestId('process-stage-leaves-ops-room-first-look')).textContent).toBe('1 leaf');
    expect(screen.queryByTestId('process-stage-partial-ops-room-first-look')).toBeNull();
  });
});

describe('DENY: a stage with no fan-out reads exactly as it always has', () => {
  it('no compute, no leaves, no flag and no help line, and its cost cell is its cost alone', async () => {
    respond([]);
    render(<ProcessesPanel dateRange={undefined} />);
    await openProcess();
    expect((await screen.findByTestId('process-stage-cost-ops-room-first-look')).textContent).toBe('$0.05');
    expect(screen.queryByTestId('process-stage-compute-ops-room-first-look')).toBeNull();
    expect(screen.queryByTestId('process-stage-leaves-ops-room-first-look')).toBeNull();
    expect(screen.queryByTestId('process-stage-fan-out-help')).toBeNull();
    expect(screen.getByTestId('process-stage-cost-incident-triage-triage').textContent).toBe('No model spend');
  });
});

/**
 * THE DRILL: a stage's leaf count opens its fan-outs, read one at a time by id on the panel's own assistant and classification
 * filters, and each leaf opens to its steps.
 */
const DRILL = {
  dimension: 'fan_out', fanOutId: 'corr-first-look-1', assistant: 'ops-premium', conversation_classification: 'premium',
  wallMs: 40_000, computeMs: 4 * M, leafCount: 3, statuses: { completed: 2, partial: 0, failed: 1 }, partial: true,
  orchestrator: { model: 'us.anthropic.claude-sonnet-4-6', inputTokens: 5000, outputTokens: 800, usd: 0.027 }, totalUsd: 0.031, unpriced: 0,
  leaves: [
    { key: 'metrics', status: 'completed', modelId: 'us.anthropic.claude-haiku-4-5', inputTokens: 2100, outputTokens: 300, usd: 0.003, modelMs: 800, toolMs: 400,
      iterations: 2, toolCalls: [{ tool: 'read_deployment_health', outcome: 'ok', ms: 400 }, { tool: 'publish_dashboard', outcome: 'refused', ms: 0 }],
      guardrail: { input: [], output: [] }, modelsUsed: [], summary: 'Read the alarm metrics.', error: null },
    { key: 'runbook', status: 'completed', modelId: 'us.anthropic.claude-haiku-4-5', inputTokens: 1800, outputTokens: 250, usd: 0.001, modelMs: 700, toolMs: 300,
      iterations: 1, toolCalls: [], guardrail: { input: [], output: ['PII:EMAIL'] }, modelsUsed: [], summary: null, error: null },
    { key: 'changes', status: 'failed', modelId: null, inputTokens: null, outputTokens: null, usd: null, modelMs: 0, toolMs: 0,
      iterations: null, toolCalls: [], guardrail: { input: [], output: [] }, modelsUsed: [], summary: null, error: 'timed out' },
  ],
};
const respondWithDrill = (drillRows: unknown[]) => svc.queryAnalytics.mockImplementation(async (q: string) => (q === 'fan_out_leaves'
  ? { data: drillRows }
  : { data: [
    { dimension: 'process', process: 'incident-response', runs: 1, ended: 1, succeeded: 1, p50_ms: 120 * M, p95_ms: 120 * M },
    team, room([{ step: 'first-look', fanOuts: 1, leaves: 3, statuses: { completed: 2, partial: 0, failed: 1 }, partialCollations: 1, computeMs: 4 * M, fanOutIds: ['corr-first-look-1'] }]),
  ] }));

describe('the stage drills down to its fan-out and each leaf', () => {
  it('opens the fan-out by its id, on the panel\'s assistant filter, with its wall time, compute, leaves, cost and partial flag', async () => {
    respondWithDrill([DRILL]);
    render(<ProcessesPanel dateRange={undefined} assistant="ops-premium" />);
    await openProcess();
    fireEvent.click(await screen.findByTestId('process-stage-leaves-open-ops-room-first-look'));
    expect((await screen.findByTestId('process-fan-out-compute')).textContent).toBe('4m');
    expect(svc.queryAnalytics).toHaveBeenCalledWith('fan_out_leaves', undefined, { fanOutId: 'corr-first-look-1', agentType: 'ops-premium' });
    expect(screen.getByTestId('process-fan-out-wall').textContent).toBe('40s');
    expect(screen.getByTestId('process-fan-out-leaf-count').textContent).toBe('3');
    expect(screen.getByTestId('process-fan-out-partial').textContent).toBe('Partial');
    expect(screen.getByTestId('process-fan-out-leaf-status-changes').textContent).toBe('Failed');
    expect(screen.getByTestId('process-fan-out-leaf-iterations-metrics').textContent).toBe('2');
    expect(screen.getByTestId('process-fan-out-leaf-guardrail-runbook').textContent).toBe('1 finding');
    expect(screen.getByTestId('process-fan-out-leaf-guardrail-metrics').textContent).toBe('Clean');
  });

  it('a leaf opens to each tool call with its outcome and time, and its summary', async () => {
    respondWithDrill([DRILL]);
    render(<ProcessesPanel dateRange={undefined} />);
    await openProcess();
    fireEvent.click(await screen.findByTestId('process-stage-leaves-open-ops-room-first-look'));
    fireEvent.click(await screen.findByTestId('process-fan-out-leaf-open-metrics'));
    expect(screen.getByTestId('process-fan-out-tool-metrics-0').textContent).toBe('read_deployment_health: ran, 0s');
    expect(screen.getByTestId('process-fan-out-tool-metrics-1').textContent).toBe('publish_dashboard: refused, 0s');
    expect(screen.getByTestId('process-fan-out-leaf-detail-metrics').textContent).toContain('Read the alarm metrics.');
  });

  it('DENY: a fan-out the route does not return for this team shows nothing of it', async () => {
    respondWithDrill([]);
    render(<ProcessesPanel dateRange={undefined} assistant="ops-premium" />);
    await openProcess();
    fireEvent.click(await screen.findByTestId('process-stage-leaves-open-ops-room-first-look'));
    expect(await screen.findByTestId('process-fan-out-none')).toBeTruthy();
    expect(screen.queryByTestId('process-fan-out-leaves')).toBeNull();
  });
});

describe('DENY: an open fan-out drill never outlives the selection it was opened on', () => {
  it('closes when another run is picked', async () => {
    respondWithDrill([DRILL]);
    render(<ProcessesPanel dateRange={undefined} />);
    await openProcess();
    fireEvent.click(await screen.findByTestId('process-stage-leaves-open-ops-room-first-look'));
    expect(await screen.findByTestId('process-fan-out-drill')).toBeTruthy();
    fireEvent.click(screen.getByTestId('process-flow-pick-a1b2c3d4e5f6'));
    await waitFor(() => expect(screen.queryByTestId('process-fan-out-drill')).toBeNull());
  });

  it('closes when the window changes', async () => {
    respondWithDrill([DRILL]);
    const view = render(<ProcessesPanel dateRange={{ start: '2026-11-01', end: '2026-11-30' }} />);
    await openProcess();
    fireEvent.click(await screen.findByTestId('process-stage-leaves-open-ops-room-first-look'));
    expect(await screen.findByTestId('process-fan-out-drill')).toBeTruthy();
    view.rerender(<ProcessesPanel dateRange={{ start: '2026-11-15', end: '2026-11-30' }} />);
    await screen.findByTestId('process-stage-leaves-open-ops-room-first-look');
    expect(screen.queryByTestId('process-fan-out-drill')).toBeNull();
  });
});
