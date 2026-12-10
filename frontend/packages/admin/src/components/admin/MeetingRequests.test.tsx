/**
 * The meeting requests waiting for an answer (DESIGN-MEETING-REQUESTS 3): when, how long and what for, Accept at the revision
 * listed, a time gone busy said as such with the list read again, and a request the notice named marked or said gone.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@ae/shared';
import '@ae/shared/i18n';
import MeetingRequests, { meetingRequestFromUrl, type MeetingRequestsApi } from './MeetingRequests';

const ID = '0192f3a4-5b6c-4d8e-9f01-23456789abcd';
const REVISION = '0192f3a4-5b6c-4d8e-9f01-000000000001';
const NO_MOVE = { starts: vi.fn(), move: vi.fn() };
const waiting = { requestId: ID, start: '2026-12-07T21:00:00.000Z', local: 'Mon, Dec 7, 2026, 1:00 PM PST', length: 30, purpose: 'Talk about a role', revision: REVISION, createdAt: '2026-12-05T10:00:00Z' };

describe('the meeting requests waiting for an answer', () => {
  it('lists when, how long and what for, and accepting one names the revision shown and reads the list again', async () => {
    const list = vi.fn().mockResolvedValueOnce({ timeZone: 'America/Los_Angeles', requests: [waiting] }).mockResolvedValueOnce({ requests: [] });
    const answer = vi.fn(async () => ({}));
    render(<MeetingRequests api={{ list, answer, ...NO_MOVE } as MeetingRequestsApi} marked={null} />);
    expect(await screen.findByText('Talk about a role')).toBeInTheDocument();
    expect(screen.getByText('Mon, Dec 7, 2026, 1:00 PM PST')).toBeInTheDocument();
    expect(screen.getByText('30 minutes')).toBeInTheDocument();
    expect(screen.getByTestId('meeting-requests-waiting')).toHaveTextContent('Times are in America/Los_Angeles');
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(answer).toHaveBeenCalledWith(ID, 'accept', REVISION);
    expect(await screen.findByRole('status')).toHaveTextContent('Accepted.');
    expect(await screen.findByText('No requests are waiting.')).toBeInTheDocument();
  });

  it('DENY: an accept on a time no longer free is said as such, and the request stays listed', async () => {
    const list = vi.fn(async () => ({ requests: [waiting] }));
    const answer = vi.fn(async () => { throw new ApiError(409, 'busy', { code: 'NO_LONGER_FREE' }); });
    render(<MeetingRequests api={{ list, answer, ...NO_MOVE }} marked={null} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(await screen.findByRole('status')).toHaveTextContent('That time is no longer free on your calendar.');
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Talk about a role')).toBeInTheDocument();
  });

  it('says when the request a notice named is no longer waiting, and reads only a request id from the link', async () => {
    render(<MeetingRequests api={{ list: async () => ({ requests: [] }), answer: vi.fn(), ...NO_MOVE }} marked={ID} />);
    expect(await screen.findByTestId('meeting-request-marked-gone')).toBeInTheDocument();
    expect(meetingRequestFromUrl(`?admin=meeting_requests&request=${ID}`)).toBe(ID);
    expect(meetingRequestFromUrl('?request=<script>')).toBeNull();
  });

  it('lists the accepted meetings ahead, and a cancel confirmed names the revision shown and reads the list again', async () => {
    const OTHER = '0192f3a4-5b6c-4d8e-9f01-23456789abce';
    const accepted = { ...waiting, requestId: OTHER, purpose: 'An accepted talk' };
    const list = vi.fn().mockResolvedValueOnce({ requests: [], accepted: [accepted] }).mockResolvedValueOnce({ requests: [], accepted: [] });
    const answer = vi.fn(async () => ({}));
    render(<MeetingRequests api={{ list, answer, ...NO_MOVE }} marked={OTHER} />);
    expect(await screen.findByText('An accepted talk')).toBeInTheDocument();
    // The accepted meeting a link named is listed, so it is not said gone.
    expect(screen.queryByTestId('meeting-request-marked-gone')).toBeNull();
    await userEvent.click(screen.getByTestId(`meeting-request-cancel-${OTHER}`));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel meeting' }));
    expect(answer).toHaveBeenCalledWith(OTHER, 'cancel', REVISION);
    expect(await screen.findByText('Cancelled. The customer is told in their conversation.')).toBeInTheDocument();
    expect(await screen.findByText('No accepted meetings are ahead.')).toBeInTheDocument();
  });

  it('moves an accepted meeting to a free start the owner picks, at the revision shown', async () => {
    const OTHER = '0192f3a4-5b6c-4d8e-9f01-23456789abce';
    const accepted = { ...waiting, requestId: OTHER, purpose: 'An accepted talk' };
    const list = vi.fn().mockResolvedValueOnce({ requests: [], accepted: [accepted] }).mockResolvedValueOnce({ requests: [], accepted: [] });
    const starts = vi.fn(async () => ({ starts: [
      { start: '2026-12-08T18:00:00.000Z', local: 'Tue, Dec 8, 2026, 10:00 AM PST' },
      { start: '2026-12-08T19:00:00.000Z', local: 'Tue, Dec 8, 2026, 11:00 AM PST' },
    ] }));
    const move = vi.fn(async () => ({}));
    render(<MeetingRequests api={{ list, answer: vi.fn(), starts, move }} marked={null} />);
    await userEvent.click(await screen.findByTestId(`meeting-request-move-${OTHER}`));
    expect(starts).toHaveBeenCalledWith(30);
    await userEvent.selectOptions(await screen.findByTestId('meeting-request-move-start'), '2026-12-08T19:00:00.000Z');
    await userEvent.click(screen.getByTestId('meeting-request-move-confirm'));
    expect(move).toHaveBeenCalledWith(OTHER, '2026-12-08T19:00:00.000Z', REVISION);
    expect(await screen.findByText('Moved. The customer is told and their calendar event moves.')).toBeInTheDocument();
  });

  it('DENY: a move form open on a meeting closes once that meeting is cancelled, so no start is offered for it', async () => {
    const OTHER = '0192f3a4-5b6c-4d8e-9f01-23456789abce';
    const accepted = { ...waiting, requestId: OTHER, purpose: 'An accepted talk' };
    const list = vi.fn().mockResolvedValueOnce({ requests: [], accepted: [accepted] }).mockResolvedValueOnce({ requests: [], accepted: [] });
    const starts = vi.fn(async () => ({ starts: [{ start: '2026-12-08T18:00:00.000Z', local: 'Tue, Dec 8, 2026, 10:00 AM PST' }] }));
    const answer = vi.fn(async () => ({}));
    render(<MeetingRequests api={{ list, answer, starts, move: vi.fn() }} marked={null} />);
    await userEvent.click(await screen.findByTestId(`meeting-request-move-${OTHER}`));
    expect(await screen.findByTestId('meeting-request-move-start')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId(`meeting-request-cancel-${OTHER}`));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel meeting' }));
    expect(await screen.findByText('Cancelled. The customer is told in their conversation.')).toBeInTheDocument();
    expect(screen.queryByTestId('meeting-request-move-form')).toBeNull();
  });

  it('DENY: accepting a move closes a move form open on the meeting it replaces', async () => {
    const OTHER = '0192f3a4-5b6c-4d8e-9f01-23456789abce';
    const accepted = { ...waiting, requestId: OTHER, purpose: 'An accepted talk' };
    const moveAsked = { ...waiting, replaces: OTHER, purpose: 'Move my talk' };
    const list = vi.fn().mockResolvedValueOnce({ requests: [moveAsked], accepted: [accepted] }).mockResolvedValueOnce({ requests: [], accepted: [{ ...accepted, requestId: ID }] });
    const starts = vi.fn(async () => ({ starts: [{ start: '2026-12-08T18:00:00.000Z', local: 'Tue, Dec 8, 2026, 10:00 AM PST' }] }));
    const answer = vi.fn(async () => ({}));
    render(<MeetingRequests api={{ list, answer, starts, move: vi.fn() }} marked={null} />);
    await userEvent.click(await screen.findByTestId(`meeting-request-move-${OTHER}`));
    expect(await screen.findByTestId('meeting-request-move-start')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId(`meeting-request-accept-${ID}`));
    expect(answer).toHaveBeenCalledWith(ID, 'accept', REVISION);
    expect(await screen.findByText('Accepted. The customer is told in their conversation.')).toBeInTheDocument();
    expect(screen.queryByTestId('meeting-request-move-form')).toBeNull();
  });
});
