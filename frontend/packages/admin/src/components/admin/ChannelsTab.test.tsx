/**
 * AN OPTIONAL CHANNEL'S VIEW (SPEC-ADMIN-CONSOLE FR61).
 *
 * Each row is worded in the reader's language from its key; a count with nothing recorded is a dash, not a zero; a failed read
 * is an error, not a table of zeroes; and the Channels section holds one view per optional channel, read under `view-analytics`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import ChannelsTab from './ChannelsTab';
import { fetchChannelHealth } from '../../services/analyticsService';
import { TAB_CAPABILITY, SECTIONS, TABS_THAT_FETCH_NOTHING_HERE } from './AdminDashboard';

vi.mock('../../services/analyticsService', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchChannelHealth: vi.fn(),
}));
const mockFetch = vi.mocked(fetchChannelHealth);
const range = { start: '2026-12-01', end: '2026-12-06' };

beforeEach(() => { mockFetch.mockReset(); });

describe('a channel view', () => {
  it('words each row from its key and shows a dash, not a zero, where nothing was recorded', async () => {
    mockFetch.mockResolvedValue([{ key: 'sent', value: 7 }, { key: 'failed', value: null }]);
    render(<ChannelsTab channel="email" dateRange={range} />);
    expect(await screen.findByText('Sent')).toBeTruthy();
    expect(screen.getByText('7')).toBeTruthy();
    expect(screen.getByText('Failed to send')).toBeTruthy();
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.queryByText('0')).toBeNull();
    expect(mockFetch).toHaveBeenCalledWith('email', range);
  });

  it('reads its own channel', async () => {
    mockFetch.mockResolvedValue([{ key: 'optOuts', value: 2 }]);
    render(<ChannelsTab channel="sms" dateRange={range} />);
    expect(await screen.findByText('Carrier opt-outs (STOP)')).toBeTruthy();
    expect(mockFetch).toHaveBeenCalledWith('sms', range);
  });

  it("says a failed read failed in the locale file's words, never the error's own, and shows no counts", async () => {
    mockFetch.mockRejectedValue(new Error('AccessDeniedException: User is not authorized to perform cloudwatch:GetMetricData'));
    render(<ChannelsTab channel="email" dateRange={range} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Could not read this channel's numbers");
    expect(alert.textContent).not.toContain('AccessDeniedException');
    expect(screen.queryByText('Sent')).toBeNull();
  });

  it('DENY: an answer for a range no longer chosen is never shown under the one that is', async () => {
    let answerFirst: (rows: Array<{ key: 'sent'; value: number }>) => void = () => undefined;
    mockFetch.mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }));
    mockFetch.mockResolvedValueOnce([{ key: 'sent', value: 3 }]);
    const view = render(<ChannelsTab channel="email" dateRange={range} />);
    const later = { start: '2026-12-02', end: '2026-12-06' };
    view.rerender(<ChannelsTab channel="email" dateRange={later} />);
    expect(await screen.findByText('3')).toBeTruthy();
    await act(async () => { answerFirst([{ key: 'sent', value: 99 }]); });
    expect(screen.getByText('3')).toBeTruthy();
    expect(screen.queryByText('99')).toBeNull();
  });
});

describe('the Channels section', () => {
  it('holds one view per optional channel, each read under view-analytics and outside the query fan-out', () => {
    expect(SECTIONS.find((s) => s.id === 'channels')?.tabs).toEqual(['email', 'sms']);
    expect(TAB_CAPABILITY.email).toBe('view-analytics');
    expect(TAB_CAPABILITY.sms).toBe('view-analytics');
    expect(TABS_THAT_FETCH_NOTHING_HERE.email).toBeTruthy();
    expect(TABS_THAT_FETCH_NOTHING_HERE.sms).toBeTruthy();
  });
});
