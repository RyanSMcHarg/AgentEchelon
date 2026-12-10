/**
 * The confirmation card (ADR-061 decision 8, rule 8): a proposal is answered by the person it is addressed to, and
 * nothing happens until they do. A reminder asks for the invitee's address and sends it with the answer; a decline
 * sends nothing else; a refusal the server named is said in the client's own words and, where the proposal can no
 * longer be answered, leaves no buttons behind (tenet D11).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@ae/shared/i18n';
import { ProposalCard } from './ProposalCard';
import { ProposalError, proposalFromMetadata } from '../services/proposalService';

const NOW = 1_800_000_000_000;
const nudge = { id: 'handle-1', op: 'send_nudge', expiresAt: NOW / 1000 + 3600 };

describe('the confirmation card', () => {
  it('sends a reminder to the address entered, and says it was sent', async () => {
    const user = userEvent.setup();
    const decide = vi.fn().mockResolvedValue({ applied: true, op: 'send_nudge', sent: true });
    render(<ProposalCard proposal={nudge} decide={decide} now={() => NOW} />);
    await user.type(screen.getByLabelText('Their email address'), 'friend@example.com');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(decide).toHaveBeenCalledWith('handle-1', 'apply', 'friend@example.com');
    expect(await screen.findByRole('status')).toHaveTextContent('Reminder sent.');
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('asks for the address before a reminder is confirmed, and calls nothing', async () => {
    const user = userEvent.setup();
    const decide = vi.fn();
    render(<ProposalCard proposal={nudge} decide={decide} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(decide).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Enter the email address to send the reminder to.');
    expect(screen.getByLabelText('Their email address')).toHaveAttribute('aria-invalid', 'true');
  });

  it('declines with no address, and says nothing was done', async () => {
    const user = userEvent.setup();
    const decide = vi.fn().mockResolvedValue({ declined: true, op: 'send_nudge' });
    render(<ProposalCard proposal={nudge} decide={decide} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Decline' }));
    expect(decide).toHaveBeenCalledWith('handle-1', 'decline', undefined);
    expect(await screen.findByRole('status')).toHaveTextContent('Declined. Nothing was done.');
  });

  it('says a proposal for someone else is theirs, in its own words, and offers no second answer', async () => {
    const user = userEvent.setup();
    const decide = vi.fn().mockRejectedValue(new ProposalError('NOT_ADDRESSEE', 'the proposal cannot be decided: not-addressee'));
    render(<ProposalCard proposal={nudge} decide={decide} now={() => NOW} />);
    await user.type(screen.getByLabelText('Their email address'), 'friend@example.com');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('status')).toHaveTextContent('This proposal is for someone else.');
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it.each([
    ['NOT_CLEARED', 'Your access does not reach this conversation.', false],
    ['CLASSIFICATION_UNREADABLE', 'This conversation cannot be acted on until its classification is set.', false],
    ['NOT_A_PERSON_SESSION', 'Answer from your own sign-in, not an administrator session.', false],
    ['UNAVAILABLE', 'The conversation could not be checked just now. Try again.', true],
  ])('says the conversation access refusal %s in its own words; only an outage may be tried again', async (code, text, retryable) => {
    const user = userEvent.setup();
    const decide = vi.fn().mockRejectedValue(new ProposalError(code as string, 'server sentence'));
    render(<ProposalCard proposal={nudge} decide={decide} now={() => NOW} />);
    await user.type(screen.getByLabelText('Their email address'), 'friend@example.com');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('status')).toHaveTextContent(text as string);
    expect(screen.queryByRole('button', { name: 'Confirm' }) !== null).toBe(retryable);
  });

  it('shows an expired proposal as expired, with nothing to press', () => {
    render(<ProposalCard proposal={{ ...nudge, expiresAt: NOW / 1000 - 1 }} decide={vi.fn()} now={() => NOW} />);
    expect(screen.getByRole('status')).toHaveTextContent('This proposal has expired.');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('opens the conversation an applied open_conversation proposal opened', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    const decide = vi.fn().mockResolvedValue({ applied: true, op: 'open_conversation', channelArn: 'arn:aws:chime:us-east-1:1:app-instance/a/channel/conv-9' });
    render(<ProposalCard proposal={{ id: 'h', op: 'open_conversation', expiresAt: NOW / 1000 + 60 }} decide={decide} now={() => NOW} onOpenConversation={open} />);
    expect(screen.queryByLabelText('Their email address')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await user.click(await screen.findByRole('button', { name: 'Open it' }));
    expect(open).toHaveBeenCalledWith('conv-9');
  });

  it('is drawn from a message\'s Metadata by one function, and nothing malformed is a proposal', () => {
    expect(proposalFromMetadata({ proposal: { id: 'h', op: 'send_nudge', expiresAt: 5 } })).toEqual({ id: 'h', op: 'send_nudge', expiresAt: 5 });
    expect(proposalFromMetadata({ proposal: { id: 'h', op: 'send_nudge' } })).toBeUndefined();
    expect(proposalFromMetadata({ proposal: 'h' })).toBeUndefined();
    expect(proposalFromMetadata({})).toBeUndefined();
  });
});

describe('a request for a person', () => {
  const asked = { id: 'handle-p', op: 'request_person', expiresAt: NOW / 1000 + 3600 };

  it('is decided first, and the applied answer then sends /person', async () => {
    const user = userEvent.setup();
    const order: string[] = [];
    const onRequestPerson = vi.fn(async () => { order.push('sent'); });
    const decide = vi.fn(async () => { order.push('recorded'); return { applied: true, op: 'request_person' }; });
    render(<ProposalCard proposal={asked} decide={decide} onRequestPerson={onRequestPerson} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(order).toEqual(['recorded', 'sent']);
    expect(decide).toHaveBeenCalledWith('handle-p', 'apply');
    expect(await screen.findByRole('status')).toHaveTextContent('A person is asked for.');
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it.each([
    ['PROPOSAL_DECIDED', 'This proposal was already answered.'],
    ['PROPOSAL_EXPIRED', 'This proposal has expired.'],
    ['NOT_ADDRESSEE', 'This proposal is for someone else.'],
  ])('DENY: a proposal the server refuses (%s) sends no /person, and says the refusal', async (code, line) => {
    const user = userEvent.setup();
    const onRequestPerson = vi.fn();
    const decide = vi.fn().mockRejectedValue(new ProposalError(code, 'refused'));
    render(<ProposalCard proposal={asked} decide={decide} onRequestPerson={onRequestPerson} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(onRequestPerson).not.toHaveBeenCalled();
    expect(await screen.findByRole('status')).toHaveTextContent(line);
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('when /person could not be sent, stays open, and the retry sends it without deciding again', async () => {
    const user = userEvent.setup();
    const decide = vi.fn().mockResolvedValue({ applied: true, op: 'request_person' });
    const onRequestPerson = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    render(<ProposalCard proposal={asked} decide={decide} onRequestPerson={onRequestPerson} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Your request could not be sent. Try again.');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('status')).toHaveTextContent('A person is asked for.');
    expect(decide).toHaveBeenCalledTimes(1);
    expect(onRequestPerson).toHaveBeenCalledTimes(2);
  });

  it('declines without sending anything', async () => {
    const user = userEvent.setup();
    const onRequestPerson = vi.fn();
    const decide = vi.fn().mockResolvedValue({ declined: true, op: 'request_person' });
    render(<ProposalCard proposal={asked} decide={decide} onRequestPerson={onRequestPerson} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onRequestPerson).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledWith('handle-p', 'decline', undefined);
  });
});

describe('a call an assistant proposed (SPEC-TELEPHONY FR9)', () => {
  const proposed = { id: 'handle-c', op: 'request_call', expiresAt: NOW / 1000 + 3600, callee: 'customer-1' };

  it('is decided first, and the applied answer then sends the person\'s own message for the member', async () => {
    const user = userEvent.setup();
    const order: string[] = [];
    const onRequestCall = vi.fn(async () => { order.push('sent'); });
    const decide = vi.fn(async () => { order.push('recorded'); return { applied: true, op: 'request_call' }; });
    render(<ProposalCard proposal={proposed} decide={decide} onRequestCall={onRequestCall} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(onRequestCall).toHaveBeenCalledWith('customer-1');
    expect(order).toEqual(['recorded', 'sent']);
    expect(await screen.findByRole('status')).toHaveTextContent('The call is asked for.');
  });

  it('DENY: a proposal already answered places no second call, and says so', async () => {
    const user = userEvent.setup();
    const onRequestCall = vi.fn();
    const decide = vi.fn().mockRejectedValue(new ProposalError('PROPOSAL_DECIDED', 'decided'));
    render(<ProposalCard proposal={proposed} decide={decide} onRequestCall={onRequestCall} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(onRequestCall).not.toHaveBeenCalled();
    expect(await screen.findByRole('status')).toHaveTextContent('This proposal was already answered.');
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('DENY: a member no longer here is called by nobody, and the card settles', async () => {
    const user = userEvent.setup();
    const decide = vi.fn().mockResolvedValue({ applied: true, op: 'request_call' });
    render(<ProposalCard proposal={proposed} decide={decide} onRequestCall={() => Promise.reject(new ProposalError('CALLEE_GONE', 'gone'))} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('status')).toHaveTextContent('The person this call was for is no longer in this conversation.');
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('declining asks for no call', async () => {
    const user = userEvent.setup();
    const onRequestCall = vi.fn();
    const decide = vi.fn().mockResolvedValue({ declined: true, op: 'request_call' });
    render(<ProposalCard proposal={proposed} decide={decide} onRequestCall={onRequestCall} now={() => NOW} />);
    await user.click(screen.getByRole('button', { name: 'Decline' }));
    expect(onRequestCall).not.toHaveBeenCalled();
  });
});
