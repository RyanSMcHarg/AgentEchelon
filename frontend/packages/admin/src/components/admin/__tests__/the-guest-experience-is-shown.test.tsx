/**
 * THE GUEST EXPERIENCE IS SHOWN IN THE CONSOLE (DESIGN-EVENT-TARGETS 13.11, step 7).
 *
 * `config/guestExperience.ts`: the Users tab renders the guest panel and funnel from the guest data, and the
 * dashboard runs the guest queries for it. Manage users' visitor toggle is covered beside its other tests
 * (`UserManagementTab.issuers.test.tsx`).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import UsersTab from '../UsersTab';
import { QUERIES_BY_TAB } from '../AdminDashboard';
import { CapabilityTestProvider } from '../../../capabilities';
import { GUEST_EXPERIENCE_SHOWN } from '../../../config/guestExperience';

vi.mock('../../../services/peopleService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/peopleService')>()),
  userManagementUrl: () => 'https://um.example/prod/users',
  listPeople: () => Promise.resolve({ users: [], membershipGroups: [] }),
}));

const guestRows = { data: [{ step: 'guest_started', journeys: 3, event_count: 3 }] } as never;

describe('the guest experience', () => {
  it('is shown', () => {
    expect(GUEST_EXPERIENCE_SHOWN).toBe(true);
  });

  it('shows the guest panel and funnel on the Users tab', () => {
    render(
      <CapabilityTestProvider capabilities={['view-users', 'view-user-activity']}>
        <UsersTab data={null} activeUsersData={null} messagingUsersData={null} messagesPerUserData={null}
          signupFunnelData={null} signinFunnelData={null} guestFunnelData={guestRows} guestRefusalsData={guestRows} isLoading={false} />
      </CapabilityTestProvider>,
    );
    expect(screen.getByTestId('guest-panel')).toBeTruthy();
    expect(screen.getByTestId('guest-funnel')).toBeTruthy();
  });

  it('runs the guest queries for the Users tab', () => {
    expect(QUERIES_BY_TAB.users).toEqual(expect.arrayContaining(['guest_to_customer_funnel', 'guest_refusals']));
  });
});
