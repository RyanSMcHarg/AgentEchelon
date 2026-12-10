/**
 * A LEAF OPENS TO ITS BRIEFING AND RESULT FROM THE ARCHIVE (DESIGN-MULTI-AGENT-STRANDS-RUNTIME, "What the archive keeps of a
 * fan-out"). The drill reads the archived exchange only when asked, through the conversation's message read (the read the
 * console records with its reason), and shows the briefing as sent and the result as collation received it beside the
 * ledger row. A fan-out the archive does not give the reader shows nothing of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import FanOutDrill from './FanOutDrill';

const svc = vi.hoisted(() => ({ queryAnalytics: vi.fn(), readFanOutExchange: vi.fn() }));
vi.mock('../../services/analyticsService', () => ({ queryAnalytics: svc.queryAnalytics }));
vi.mock('../../services/adminConversationService', () => ({ readFanOutExchange: svc.readFanOutExchange }));

const CHANNEL = 'arn:aws:chime:us-east-1:1:app-instance/app/channel/conv-1';
const leaf = { key: 'metrics', status: 'completed', modelId: 'us.haiku', inputTokens: 10, outputTokens: 2, usd: 0.001, modelMs: 100, toolMs: 20, iterations: 2, toolCalls: [], guardrail: { input: [], output: [] }, modelsUsed: ['us.haiku'], summary: 'errors doubled', error: null };
const row = { fanOutId: 'corr-1', channelArn: CHANNEL, wallMs: 900, computeMs: 120, leafCount: 1, partial: false, orchestrator: { model: 'us.sonnet', usd: 0.01 }, totalUsd: 0.011, leaves: [leaf] };

const renderDrill = () => render(<FanOutDrill fanOutIds={['corr-1']} dateRange={undefined} fmtDuration={(v) => String(v)} fmtUsd={(v) => String(v)} onClose={() => undefined} />);

beforeEach(() => {
  vi.clearAllMocks();
  svc.queryAnalytics.mockResolvedValue({ data: [row] });
});
afterEach(() => cleanup());

describe('a leaf opens to its archived briefing and result', () => {
  it('reads the archive only when asked, through the conversation, and shows the briefing and the result', async () => {
    svc.readFanOutExchange.mockResolvedValue({
      fanOutId: 'corr-1', channelArn: CHANNEL,
      leaves: [{ key: 'metrics', status: 'completed', briefing: { prompt: 'Your subtask (metrics): read the alarm', tools: ['read_deployment_health'], modelId: 'us.haiku' }, result: { status: 'completed', summary: 'errors doubled', draft: 'Errors doubled at 10:02.' } }],
    });
    renderDrill();
    fireEvent.click(await screen.findByTestId('process-fan-out-leaf-open-metrics'));
    expect(svc.readFanOutExchange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('process-fan-out-archive-open-metrics'));
    expect(svc.readFanOutExchange).toHaveBeenCalledWith(CHANNEL, 'corr-1');
    expect((await screen.findByTestId('process-fan-out-archive-briefing-metrics')).textContent).toContain('read the alarm');
    expect(screen.getByTestId('process-fan-out-archive-result-metrics').textContent).toContain('Errors doubled at 10:02.');
  });

  it('DENY: a fan-out the archive does not give this reader shows none of it', async () => {
    svc.readFanOutExchange.mockResolvedValue(null);
    renderDrill();
    fireEvent.click(await screen.findByTestId('process-fan-out-leaf-open-metrics'));
    fireEvent.click(screen.getByTestId('process-fan-out-archive-open-metrics'));
    await screen.findByText('The archive holds no exchange for this fan-out.');
    expect(screen.queryByTestId('process-fan-out-archive-briefing-metrics')).toBeNull();
  });

  it('DENY: an answer for a fan-out no longer picked never shows under the one that is', async () => {
    svc.queryAnalytics.mockImplementation(async (_q: string, _d: unknown, extra: { fanOutId: string }) => ({ data: [{ ...row, fanOutId: extra.fanOutId }] }));
    let answer: (v: unknown) => void = () => undefined;
    svc.readFanOutExchange.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    render(<FanOutDrill fanOutIds={['corr-1', 'corr-2']} dateRange={undefined} fmtDuration={(v) => String(v)} fmtUsd={(v) => String(v)} onClose={() => undefined} />);
    fireEvent.click(await screen.findByTestId('process-fan-out-leaf-open-metrics'));
    fireEvent.click(screen.getByTestId('process-fan-out-archive-open-metrics'));
    expect(svc.readFanOutExchange).toHaveBeenCalledWith(CHANNEL, 'corr-1');
    // Another fan-out is picked while the first one's archive is still being read.
    fireEvent.click(screen.getByTestId('process-fan-out-pick-corr-2'));
    fireEvent.click(await screen.findByTestId('process-fan-out-leaf-open-metrics'));
    await act(async () => {
      answer({
        fanOutId: 'corr-1', channelArn: CHANNEL,
        leaves: [{ key: 'metrics', status: 'completed', briefing: { prompt: 'Your subtask (metrics): the first fan-out', tools: [], modelId: 'us.haiku' }, result: { status: 'completed', summary: 's', draft: 'd' } }],
      });
    });
    expect(screen.queryByTestId('process-fan-out-archive-briefing-metrics')).toBeNull();
    expect(screen.queryByText(/the first fan-out/)).toBeNull();
  });
});
