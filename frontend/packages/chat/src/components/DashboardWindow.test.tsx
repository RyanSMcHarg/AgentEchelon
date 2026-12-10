/**
 * A CONVERSATION'S DASHBOARD, ALONE IN THE WINDOW (`?conversation=<id>&view=dashboard`): the address every client links to. It is
 * read with the member's own session for that one conversation, shown in a frame that runs nothing, says why where it cannot be read
 * (a person not in the conversation is refused by the exchange), goes on to a page dashboard's member link, and reads again each time
 * the window is shown again, never on a timer.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import '@ae/shared/i18n';
import DashboardWindow, { dashboardHref, dashboardWindowRequest } from './DashboardWindow';
import { DashboardError } from '../services/dashboardService';

vi.mock('@ae/shared', async (actual) => ({ ...await actual<typeof import('@ae/shared')>(), APP_INSTANCE_ARN: 'arn:aws:chime:us-east-1:1:app-instance/i' }));

const ROOM = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/esc-1';
const frame = () => document.querySelector('iframe');
afterEach(() => vi.restoreAllMocks());

describe('the address', () => {
  it('names one conversation and the dashboard view, and reads back the conversation it names', () => {
    expect(dashboardHref('esc-1')).toBe('?conversation=esc-1&view=dashboard');
    expect(dashboardWindowRequest('?conversation=esc-1&view=dashboard')).toBe('esc-1');
  });
  it.each([
    ['no view', '?conversation=esc-1'],
    ['another view', '?conversation=esc-1&view=meeting'],
    ['no conversation', '?view=dashboard'],
    ['a conversation id that is not one', '?conversation=../x&view=dashboard'],
  ])('DENY: %s opens no dashboard window', (_why, search) => {
    expect(dashboardWindowRequest(search)).toBeNull();
  });
});

describe('the window', () => {
  it("reads the named conversation's dashboard with the member's own session, in a frame that runs nothing", async () => {
    const read = vi.fn().mockResolvedValue('<main class="dash">figures</main>');
    render(<DashboardWindow conversationId="esc-1" read={read} link={vi.fn()} />);
    await vi.waitFor(() => expect(frame()).not.toBeNull());
    expect(read).toHaveBeenCalledWith(ROOM);
    expect(frame()!.getAttribute('sandbox')).toBe('allow-popups allow-popups-to-escape-sandbox');
    expect(frame()!.getAttribute('srcdoc')).toContain('figures');
    expect(screen.getByRole('link', { name: 'Open the conversation' }).getAttribute('href')).toMatch(/\?conversation=esc-1$/);
  });

  it('DENY: a person not in the conversation is refused, and told so in their own words', async () => {
    const read = vi.fn().mockRejectedValue(new DashboardError('NOT_A_MEMBER'));
    render(<DashboardWindow conversationId="esc-1" read={read} link={vi.fn()} />);
    expect(await screen.findByText('Only the people in this conversation can open its dashboard.')).toBeTruthy();
    expect(frame()).toBeNull();
  });

  it('a page dashboard, which publishes no snapshot, goes on to its member link', async () => {
    const replace = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, replace } as unknown as Location);
    const link = vi.fn().mockResolvedValue('https://d1.cloudfront.net/dashboards/premium/esc-1/page.html?Signature=x');
    render(<DashboardWindow conversationId="esc-1" read={vi.fn().mockRejectedValue(new DashboardError('NOT_PUBLISHED'))} link={link} />);
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith('https://d1.cloudfront.net/dashboards/premium/esc-1/page.html?Signature=x'));
    expect(link).toHaveBeenCalledWith('esc-1');
  });

  it('reads again each time the window is shown again, and not otherwise', async () => {
    const read = vi.fn().mockResolvedValue('<main>figures</main>');
    render(<DashboardWindow conversationId="esc-1" read={read} link={vi.fn()} />);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(read).toHaveBeenCalledTimes(1);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });
});
