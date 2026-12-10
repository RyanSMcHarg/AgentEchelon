/**
 * CallHostControls: a host lists the conversation's phone participants and mutes or unmutes one (SPEC-TELEPHONY FR21). The server
 * decides who hosts; a refusal (a non-host, a customer) is said from the copy, and nothing is shown as changed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const listCallLegs = vi.fn();
const muteCallLeg = vi.fn();
vi.mock('../services/conversationManagementService', () => ({
  listCallLegs: (...a: unknown[]) => listCallLegs(...a),
  muteCallLeg: (...a: unknown[]) => muteCallLeg(...a),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, o?: { name?: string }) => (o?.name ? `${k}:${o.name}` : k) }) }));

import CallHostControls from './CallHostControls';

const ARN = 'arn:aws:chime:us-east-1:111:app-instance/i/channel/c1';
const LEG = `CA${'a'.repeat(32)}`;
const CUSTOMER = 'arn:aws:chime:us-east-1:111:app-instance/i/user/cust';

describe('CallHostControls', () => {
  beforeEach(() => { listCallLegs.mockReset(); muteCallLeg.mockReset(); });

  it('lists the phone participants by name, and mutes then unmutes one', async () => {
    listCallLegs.mockResolvedValue([{ callSid: LEG, member: CUSTOMER, consented: true }]);
    muteCallLeg.mockResolvedValue(undefined);
    render(<CallHostControls conversationArn={ARN} nameOf={() => 'Casey'} />);
    fireEvent.click(screen.getByText('membersPanel.callHost.load'));
    const mute = await screen.findByLabelText('membersPanel.callHost.muteLabel:Casey');
    fireEvent.click(mute);
    await waitFor(() => expect(muteCallLeg).toHaveBeenCalledWith(ARN, LEG, true));
    fireEvent.click(await screen.findByLabelText('membersPanel.callHost.unmuteLabel:Casey'));
    await waitFor(() => expect(muteCallLeg).toHaveBeenLastCalledWith(ARN, LEG, false));
  });

  it('opens each toggle on the mute the connector holds now: a muted leg offers unmute first', async () => {
    listCallLegs.mockResolvedValue([{ callSid: LEG, member: CUSTOMER, consented: true, muted: true }]);
    muteCallLeg.mockResolvedValue(undefined);
    render(<CallHostControls conversationArn={ARN} nameOf={() => 'Casey'} />);
    fireEvent.click(screen.getByText('membersPanel.callHost.load'));
    fireEvent.click(await screen.findByLabelText('membersPanel.callHost.unmuteLabel:Casey'));
    await waitFor(() => expect(muteCallLeg).toHaveBeenCalledWith(ARN, LEG, false));
  });

  it.each(['NOT_A_HOST', 'A_CUSTOMER_HOSTS_NOTHING'])('DENY: a refusal (%s) is said from the copy, and nothing is listed', async (code) => {
    listCallLegs.mockRejectedValue(new Error(code));
    render(<CallHostControls conversationArn={ARN} nameOf={() => 'Casey'} />);
    fireEvent.click(screen.getByText('membersPanel.callHost.load'));
    expect(await screen.findByRole('alert')).toHaveTextContent('membersPanel.callHost.refused');
    expect(screen.queryByText('Casey')).toBeNull();
  });

  it('DENY: a refused mute shows nothing changed', async () => {
    listCallLegs.mockResolvedValue([{ callSid: LEG, member: CUSTOMER, consented: true }]);
    muteCallLeg.mockRejectedValue(new Error('NOT_A_HOST'));
    render(<CallHostControls conversationArn={ARN} nameOf={() => 'Casey'} />);
    fireEvent.click(screen.getByText('membersPanel.callHost.load'));
    fireEvent.click(await screen.findByLabelText('membersPanel.callHost.muteLabel:Casey'));
    expect(await screen.findByRole('alert')).toHaveTextContent('membersPanel.callHost.refused');
    expect(screen.getByLabelText('membersPanel.callHost.muteLabel:Casey')).toBeTruthy();
  });
});
