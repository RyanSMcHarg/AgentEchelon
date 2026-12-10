/**
 * One message on screen: who said it, what it reads, and what the platform asked to draw beside it.
 */
import { describe, it, expect, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { memberNameResolver } from '@ae/shared/utils/addressTokens.ts';
import { MessageRow } from './MessageRow';
import { renderWidget } from '../test/render';
import type { WidgetMessage } from '../messaging/messageFormat';
import type { RegistrationState } from '../session/useRegistration';
import en from '../locales/en.json';

const BOT = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/atlas';

const msg = (extra: Partial<WidgetMessage> = {}): WidgetMessage => ({
  id: 'm1',
  content: 'Hello',
  sender: { arn: BOT, name: 'Atlas' },
  timestamp: new Date('2026-11-09T10:00:00Z'),
  isBot: true,
  mine: false,
  inFlight: false,
  targeted: false,
  status: 'sent',
  ...extra,
});

const reg = (over: Partial<RegistrationState> = {}): RegistrationState => ({ busy: false, onSubmit: vi.fn(), ...over });

describe('who said it', () => {
  it('names each assistant by its own sender name', () => {
    renderWidget(<MessageRow message={msg({ sender: { arn: BOT, name: 'Echo' } })} showHeader />);
    expect(screen.getByText('Echo')).toBeInTheDocument();
    expect(screen.queryByText('Assistant')).toBeNull();
  });

  it('falls back to a translated label when the sender carries no name', () => {
    renderWidget(<MessageRow message={msg({ sender: { arn: BOT, name: '' } })} showHeader />);
    expect(screen.getByText(en.widget.assistant)).toBeInTheDocument();
  });

  it('drops the header on a continuation', () => {
    renderWidget(<MessageRow message={msg()} showHeader={false} />);
    expect(screen.queryByText('Atlas')).toBeNull();
  });
});

describe('what it reads', () => {
  it('displays a mention or address token as a name', () => {
    renderWidget(<MessageRow message={msg({ content: '.<Dana|dana-id> hello @<Sam|sam-id>', isBot: false, sender: { arn: 'x', name: 'Rae' } })} showHeader />);
    expect(screen.getByText(/@Sam/)).toBeInTheDocument();
    expect(screen.queryByText(/sam-id/)).toBeNull();
    expect(screen.queryByText(/dana-id/)).toBeNull();
  });

  it('shows a mention by the roster\'s current name for the id its token carries, not the name it was written with', () => {
    const resolveName = memberNameResolver([{ userArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/sam-id', name: 'Samantha Reyes' }]);
    renderWidget(<MessageRow message={msg({ content: 'ask @<Sam Old|sam-id> today', isBot: false, sender: { arn: 'x', name: 'Rae' } })} showHeader resolveName={resolveName} />);
    expect(screen.getByText(/@Samantha Reyes/)).toBeInTheDocument();
    expect(screen.queryByText(/Sam Old/)).toBeNull();
  });

  it('shows a mention whose id the roster does not name by the name its token was written with', () => {
    const resolveName = memberNameResolver([{ userArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/sam-id', name: 'Samantha Reyes' }]);
    renderWidget(<MessageRow message={msg({ content: 'ask @<Dana|dana-id> today', isBot: false, sender: { arn: 'x', name: 'Rae' } })} showHeader resolveName={resolveName} />);
    expect(screen.getByText(/@Dana/)).toBeInTheDocument();
    expect(screen.queryByText(/dana-id/)).toBeNull();
  });

  it('shows an assistant mention by the assistant\'s display name on the roster', () => {
    const resolveName = memberNameResolver([{ userArn: BOT, name: 'Atlas Advisor' }]);
    renderWidget(<MessageRow message={msg({ content: '@<Atlas|atlas> what changed?', isBot: false, sender: { arn: 'x', name: 'Rae' } })} showHeader resolveName={resolveName} />);
    expect(screen.getByText(/@Atlas Advisor/)).toBeInTheDocument();
  });

  it('shows a message still being written as text with animated dots, announced as status', () => {
    const { container } = renderWidget(<MessageRow message={msg({ inFlight: true, content: 'Analyzing...' })} showHeader />);
    expect(screen.getByRole('status')).toHaveTextContent('Analyzing');
    expect(screen.getByRole('status').textContent).not.toMatch(/\.\.\./);
    expect(container.querySelectorAll('.aeaw__dot')).toHaveLength(3);
  });

  it('renders Markdown tables from the assistant', () => {
    const { container } = renderWidget(<MessageRow message={msg({ content: '| A |\n| --- |\n| 1 |' })} showHeader />);
    expect(container.querySelector('table td')?.textContent).toBe('1');
  });
});

describe('feedback', () => {
  it('records a vote with its value and shows that it was', async () => {
    const user = userEvent.setup();
    const onFeedback = vi.fn(async () => true);
    renderWidget(<MessageRow message={msg()} showHeader handlers={{ onFeedback }} />);
    await user.click(screen.getByRole('button', { name: 'Helpful' }));
    expect(onFeedback).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1' }), 'up');
    expect(await screen.findByText(en.widget.message.votedUp)).toBeInTheDocument();
  });

  it('says so when a vote could not be recorded, and offers the buttons again', async () => {
    const user = userEvent.setup();
    renderWidget(<MessageRow message={msg()} showHeader handlers={{ onFeedback: async () => false }} />);
    await user.click(screen.getByRole('button', { name: 'Not helpful' }));
    expect(await screen.findByText(en.widget.message.voteNotRecorded)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Helpful' })).toBeInTheDocument();
  });

  it('offers no thumbs on the person\'s own message or on one still being written', () => {
    const onFeedback = vi.fn(async () => true);
    const { unmount } = renderWidget(<MessageRow message={msg({ isBot: false, mine: true })} showHeader handlers={{ onFeedback }} />);
    expect(screen.queryByRole('button', { name: 'Helpful' })).toBeNull();
    unmount();
    renderWidget(<MessageRow message={msg({ inFlight: true })} showHeader handlers={{ onFeedback }} />);
    expect(screen.queryByRole('button', { name: 'Helpful' })).toBeNull();
  });
});

describe('the contact form', () => {
  const asks = msg({ contactForm: 'general', content: 'Share your details' });

  it('appears where this session can register, and validates before sending', async () => {
    const user = userEvent.setup();
    const registration = reg();
    renderWidget(<MessageRow message={asks} showHeader handlers={{ registration }} />);
    await user.click(screen.getByRole('button', { name: en.widget.contact.submit }));
    expect(await screen.findByText(en.widget.contact.errors.name)).toBeInTheDocument();
    expect(registration.onSubmit).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText(new RegExp(en.widget.contact.name)), 'Rae Li');
    await user.type(screen.getByLabelText(new RegExp(en.widget.contact.email)), 'rae@example.com');
    await user.type(screen.getByLabelText(en.widget.contact.company), 'Acme');
    await user.type(screen.getByLabelText(en.widget.contact.phone), '+44 20 7946 0000');
    await user.type(screen.getByLabelText(en.widget.contact.note), 'Pricing for a team');
    await user.click(screen.getByRole('button', { name: en.widget.contact.submit }));
    // THE KIND THE PLATFORM DECLARED, the "what brings you here" answer as the reason, and the number beside the address.
    expect(registration.onSubmit).toHaveBeenCalledWith({ name: 'Rae Li', company: 'Acme', kind: 'general', reason: 'Pricing for a team' }, 'rae@example.com', '+44 20 7946 0000', undefined);
  });

  it('is absent where this session cannot register', () => {
    renderWidget(<MessageRow message={asks} showHeader />);
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('requires what a declared kind requires and shows its own labels, by the kind the platform declared', async () => {
    vi.stubEnv('VITE_WIDGET_CONTACT_KINDS', JSON.stringify([
      { id: 'partner', required: ['company'], labels: { note: { en: 'What would you like to build together?' } } },
    ]));
    try {
      const user = userEvent.setup();
      renderWidget(<MessageRow message={msg({ contactForm: 'partner' })} showHeader handlers={{ registration: reg() }} />);
      expect(screen.getByLabelText('What would you like to build together?')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: en.widget.contact.submit }));
      expect(await screen.findByText(en.widget.contact.errors.company)).toBeInTheDocument();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('asks only for a name and an address on the general form, with the widget\'s own labels', async () => {
    const user = userEvent.setup();
    renderWidget(<MessageRow message={asks} showHeader handlers={{ registration: reg() }} />);
    expect(screen.getByLabelText(en.widget.contact.note)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en.widget.contact.submit }));
    expect(await screen.findByText(en.widget.contact.errors.name)).toBeInTheDocument();
    expect(screen.queryByText(en.widget.contact.errors.company)).toBeNull();
  });

  it('says where the link went once registered, and shows a refusal beside the fields', () => {
    const { unmount } = renderWidget(<MessageRow message={asks} showHeader handlers={{ registration: reg({ done: { outcome: 'sent', email: 'r@e.co' } }) }} />);
    expect(screen.getByRole('status')).toHaveTextContent('r@e.co');
    unmount();
    renderWidget(<MessageRow message={asks} showHeader handlers={{ registration: reg({ error: 'claimed' }) }} />);
    expect(screen.getByRole('alert')).toHaveAttribute('data-code', 'claimed');
  });
});

describe('the approve control', () => {
  const action = { action: 'approve-registration' as const, registrationId: 'r1' };

  it('calls its seam and says where to approve when no route serves it', async () => {
    const user = userEvent.setup();
    const onApprove = vi.fn(async () => 'unavailable' as const);
    renderWidget(<MessageRow message={msg({ approval: action })} showHeader handlers={{ onApprove }} />);
    await user.click(screen.getByRole('button', { name: en.widget.approval.approve }));
    expect(onApprove).toHaveBeenCalledWith(action);
    expect(await screen.findByText(en.widget.approval.unavailable)).toBeInTheDocument();
  });

  it('shows the action once approved', async () => {
    const user = userEvent.setup();
    renderWidget(<MessageRow message={msg({ approval: action })} showHeader handlers={{ onApprove: async () => 'approved' }} />);
    await user.click(screen.getByRole('button', { name: en.widget.approval.approve }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(en.widget.approval.done));
  });
});

describe('a message that did not send', () => {
  it('says so and offers to try again', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    renderWidget(<MessageRow message={msg({ status: 'failed', mine: true, isBot: false })} showHeader handlers={{ onRetry }} />);
    expect(screen.getByRole('alert')).toHaveTextContent(en.widget.message.failed);
    await user.click(screen.getByRole('button', { name: en.widget.message.retry }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('a meeting card', () => {
  const card = { event: 'meeting-started' as const, conversationId: 'meeting-1' };

  it('offers Join where the session holds meetings, opening the meeting by its own conversation', async () => {
    const onJoinMeeting = vi.fn();
    renderWidget(<MessageRow message={msg({ isBot: true, meetingCard: card })} showHeader handlers={{ onJoinMeeting }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(onJoinMeeting).toHaveBeenCalledWith('meeting-1');
  });

  it('DENY: offers no Join where the session holds none, or for a meeting that ended', () => {
    const { unmount } = renderWidget(<MessageRow message={msg({ isBot: true, meetingCard: card })} showHeader handlers={{}} />);
    expect(screen.queryByRole('button', { name: 'Join meeting' })).toBeNull();
    unmount();
    renderWidget(<MessageRow message={msg({ isBot: true, meetingCard: { event: 'meeting-ended', conversationId: 'meeting-1' } })} showHeader handlers={{ onJoinMeeting: vi.fn() }} />);
    expect(screen.queryByRole('button', { name: 'Join meeting' })).toBeNull();
  });
});
