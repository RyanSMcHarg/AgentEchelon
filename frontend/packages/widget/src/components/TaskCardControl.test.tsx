/**
 * THE WIDGET'S TASK CARD: a choice is taken once, through the server; a refusal is a settled line, an outage leaves the
 * card open to try again, and a form or document card asks the person to write instead of drawing what it cannot.
 */
import { describe, it, expect, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskCardError } from '@ae/shared/services/taskCard.ts';
import { TaskCardControl } from './TaskCardControl';
import { renderWidget } from '../test/render';
import en from '../locales/en.json';

const card = { id: 't1', state: 'confirm', choices: ['Accept', 'Decline'] };

describe('the widget task card', () => {
  it('takes one choice, once, and says what was chosen', async () => {
    const onChoose = vi.fn().mockResolvedValue({ state: 'accepted' });
    renderWidget(<TaskCardControl card={card} onChoose={onChoose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(en.widget.taskCard.done.replace('{{choice}}', 'Accept')));
    expect(onChoose).toHaveBeenCalledTimes(1);
    expect(onChoose).toHaveBeenCalledWith(card, 'Accept');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a refusal that settles it is drawn closed, with no choices', async () => {
    renderWidget(<TaskCardControl card={card} onChoose={() => Promise.reject(new TaskCardError('SETTLED', 'settled'))} />);
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(en.widget.taskCard.closed));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('an outage says so and leaves the choices to try again', async () => {
    const onChoose = vi.fn().mockRejectedValueOnce(new TaskCardError('UNAVAILABLE', 'down')).mockResolvedValueOnce({ state: 'x' });
    renderWidget(<TaskCardControl card={card} onChoose={onChoose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(en.widget.taskCard.unavailable));
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument());
    expect(onChoose).toHaveBeenCalledTimes(2);
  });

  it('an expired card offers nothing', () => {
    renderWidget(<TaskCardControl card={{ ...card, expiresAt: 100 }} onChoose={vi.fn()} now={() => 200_000} />);
    expect(screen.getByRole('status')).toHaveTextContent(en.widget.taskCard.expired);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a form or a document card asks the person to write instead', () => {
    renderWidget(<TaskCardControl card={{ ...card, fields: [{ name: 'note', type: 'text' }] }} onChoose={vi.fn()} />);
    expect(screen.getByText(en.widget.taskCard.writeInstead)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
