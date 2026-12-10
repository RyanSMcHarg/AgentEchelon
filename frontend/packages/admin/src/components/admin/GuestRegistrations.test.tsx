/**
 * The registrations waiting for an operator (B6, P-12): what each visitor registered and where the link goes,
 * Approve, which emails it, a refused approval said with its code, and a deployment that sends each link
 * straight away (its listing route is not served) said as such rather than shown as an empty queue.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '@ae/shared';
import '@ae/shared/i18n';
import GuestRegistrations, { type RegistrationsApi } from './GuestRegistrations';
import { registrationFromUrl } from './registrationLink';
import { CapabilityTestProvider } from '../../capabilities';

const ID = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';
const REVISION = '0192f3a4-5b6c-7d8e-9f01-000000000001';
const waiting = { registrationId: ID, fields: { name: 'Ada', company: 'Example Co' }, deliverTo: 'ada@example.com', revision: REVISION, createdAt: '2026-10-19T10:00:00Z' };

describe('the registrations waiting for approval', () => {
  it('lists what each visitor registered, and approving one emails its link and refreshes the list', async () => {
    const list = vi.fn().mockResolvedValueOnce({ registrations: [waiting] }).mockResolvedValueOnce({ registrations: [] });
    const approve = vi.fn(async () => ({ status: 'sent' }));
    render(<GuestRegistrations api={{ list, approve, reject: vi.fn() } as RegistrationsApi} />);
    expect(await screen.findByText('Ada')).toBeInTheDocument();
    expect(screen.getByText('Example Co')).toBeInTheDocument();
    expect(screen.getByText('ada@example.com')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(approve).toHaveBeenCalledWith(ID, REVISION);
    expect(await screen.findByRole('status')).toHaveTextContent('Approved: the sign-in link was emailed.');
    expect(await screen.findByText('No registration is waiting.')).toBeInTheDocument();
  });

  it('says a refused approval with its code', async () => {
    const approve = vi.fn(async () => { throw new ApiError(503, 'unsent', { code: 'CLAIM_EMAIL_UNSENT' }); });
    render(<GuestRegistrations api={{ list: async () => ({ registrations: [waiting] }), approve, reject: vi.fn() }} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('status')).toHaveTextContent('The registration could not be approved (CLAIM_EMAIL_UNSENT).');
  });

  it('DENY: a registration changed since it was shown is said as such, and the list is read again to show it as it is', async () => {
    const changed = { ...waiting, fields: { name: 'Mallory' }, deliverTo: 'mallory@example.com', revision: '0192f3a4-5b6c-7d8e-9f01-000000000002' };
    const list = vi.fn().mockResolvedValueOnce({ registrations: [waiting] }).mockResolvedValueOnce({ registrations: [changed] });
    const approve = vi.fn(async () => { throw new ApiError(409, 'changed', { code: 'REGISTRATION_CHANGED' }); });
    render(<GuestRegistrations api={{ list, approve, reject: vi.fn() }} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(approve).toHaveBeenCalledWith(ID, REVISION);
    expect(await screen.findByRole('status')).toHaveTextContent('This registration changed after it was shown, so nothing was sent. The list now shows it as it is.');
    expect(await screen.findByText('mallory@example.com')).toBeInTheDocument();
    expect(screen.queryByText('ada@example.com')).not.toBeInTheDocument();
    // Approving again names the revision now on screen.
    approve.mockResolvedValueOnce({ status: 'sent' } as never);
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(approve).toHaveBeenLastCalledWith(ID, changed.revision);
  });

  it('says a deployment sends each link straight away when the listing is not served, and when it cannot be read', async () => {
    const { unmount } = render(<GuestRegistrations api={{ list: async () => { throw new ApiError(404, 'Not Found'); }, approve: vi.fn(), reject: vi.fn() }} />);
    expect(await screen.findByText("This deployment sends each registration's sign-in link as soon as the visitor registers.")).toBeInTheDocument();
    unmount();
    render(<GuestRegistrations api={{ list: async () => { throw new ApiError(500, 'boom'); }, approve: vi.fn(), reject: vi.fn() }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The registrations could not be read.');
  });

  it('declines one only once confirmed (D4): the first press asks, Cancel declines nothing, and Decline names the revision on screen', async () => {
    const list = vi.fn().mockResolvedValueOnce({ registrations: [waiting] }).mockResolvedValueOnce({ registrations: [] });
    const approve = vi.fn();
    const reject = vi.fn(async () => ({ status: 'rejected' }));
    render(<GuestRegistrations api={{ list, approve, reject }} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    expect(reject).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('No sign-in link is sent, the address is forgotten, and this visit cannot register again.');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(reject).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await userEvent.click(screen.getByTestId(`registration-reject-${ID}-confirm-button`));
    expect(reject).toHaveBeenCalledWith(ID, REVISION);
    expect(approve).not.toHaveBeenCalled();
    expect(await screen.findByRole('status')).toHaveTextContent('Declined. Nothing was sent, and the address is forgotten.');
    expect(await screen.findByText('No registration is waiting.')).toBeInTheDocument();
  });

  it('says a refused decline with its code', async () => {
    const reject = vi.fn(async () => { throw new ApiError(503, 'x', { code: 'REGISTRATION_UNAVAILABLE' }); });
    render(<GuestRegistrations api={{ list: async () => ({ registrations: [waiting] }), approve: vi.fn(), reject }} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    await userEvent.click(screen.getByTestId(`registration-reject-${ID}-confirm-button`));
    expect(await screen.findByRole('status')).toHaveTextContent('The registration could not be declined (REGISTRATION_UNAVAILABLE).');
  });

  // THE NOTICE'S LINK (DESIGN-EVENT-TARGETS 13.11): `?registration=<id>` marks the registration it named.
  it('marks the registration a notice named, and says how many are waiting', async () => {
    const other = { ...waiting, registrationId: '0192f3a4-5b6c-7d8e-9f01-23456789abce', fields: { name: 'Grace' } };
    const { container } = render(<GuestRegistrations api={{ list: async () => ({ registrations: [other, waiting] }), approve: vi.fn(), reject: vi.fn() }} marked={ID} />);
    expect(await screen.findByTestId('registrations-waiting')).toHaveTextContent('2 registrations are waiting.');
    const row = container.querySelector(`tr[data-row-key="${ID}"]`);
    expect(row?.className).toContain('registration-marked');
    expect(container.querySelectorAll('tr.registration-marked')).toHaveLength(1);
    expect(screen.queryByTestId('registration-marked-gone')).toBeNull();
  });

  it('says the named registration is no longer waiting when it is not listed', async () => {
    render(<GuestRegistrations api={{ list: async () => ({ registrations: [] }), approve: vi.fn(), reject: vi.fn() }} marked={ID} />);
    expect(await screen.findByTestId('registration-marked-gone')).toHaveTextContent('is no longer waiting');
    expect(screen.getByTestId('registrations-waiting')).toHaveTextContent('0 registrations are waiting.');
  });

  it('reads only a registration id from the link', () => {
    expect(registrationFromUrl(`?admin=users&registration=${ID}`)).toBe(ID);
    expect(registrationFromUrl('?admin=users&registration=not-an-id')).toBeNull();
    expect(registrationFromUrl(`?registration=${ID.toUpperCase()}`)).toBeNull();
    expect(registrationFromUrl('?admin=users')).toBeNull();
  });

  it('DENY: the link opens nothing for a session that does not hold approve-registrations', async () => {
    const list = vi.fn(async () => ({ registrations: [waiting] }));
    render(
      <CapabilityTestProvider capabilities={['view-users']}>
        <GuestRegistrations api={{ list, approve: vi.fn(), reject: vi.fn() }} marked={ID} />
      </CapabilityTestProvider>,
    );
    expect(screen.queryByTestId('guest-registrations')).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });
});
