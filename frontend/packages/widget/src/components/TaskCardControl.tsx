/**
 * A TASK CARD IN THE WIDGET (ADR-063 decision 2): the choices a workflow's task step offers the person it waits on, read
 * from the targeted message's Metadata by the same parser the chat app uses (`@ae/shared/services/taskCard.ts`). Pressing
 * a choice takes it once, through the server, which checks the task is still theirs in the state the card was drawn for.
 * A card that asks for a form or a document is answered by writing in the conversation, which the task also takes.
 * Every outcome is a settled, localized line in a `status` region, never a raw error.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FORM_ANSWER_CHOICE, TaskCardError, type TaskCardOnMessage } from '@ae/shared/services/taskCard.ts';

/** Codes after which the card cannot be answered again; anything else (an outage) leaves it open to try again. */
const FINAL_CODES = new Set(['NOT_FOUND', 'NOT_ASSIGNEE', 'SETTLED', 'STATE_MOVED', 'NOT_A_MEMBER', 'CONVERSATION_ARCHIVED',
  'NOT_CLEARED', 'CLASSIFICATION_UNREADABLE', 'NOT_A_PERSON_SESSION']);

type CardState = { kind: 'open' } | { kind: 'choosing' } | { kind: 'done'; choice: string } | { kind: 'error'; final: boolean };

export function TaskCardControl({ card, onChoose, now = Date.now }: {
  card: TaskCardOnMessage;
  onChoose: (card: TaskCardOnMessage, choice: string) => Promise<unknown>;
  now?: () => number;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<CardState>({ kind: 'open' });
  const expired = card.expiresAt !== undefined && card.expiresAt * 1000 <= now();
  // A form's answer and a document's approval need what the widget does not draw: the person answers by writing.
  const writeInstead = !!card.fields?.length || !!card.documents;
  const choices = card.choices.filter((c) => c !== FORM_ANSWER_CHOICE);

  if (state.kind === 'done') return <p className="aeaw__task-card-done" role="status">{t('widget.taskCard.done', { choice: state.choice })}</p>;
  if (expired) return <p className="aeaw__task-card-done" role="status">{t('widget.taskCard.expired')}</p>;
  if (state.kind === 'error' && state.final) return <p className="aeaw__task-card-done" role="status">{t('widget.taskCard.closed')}</p>;
  if (writeInstead || !choices.length) return <p className="aeaw__task-card-help">{t('widget.taskCard.writeInstead')}</p>;

  const choose = (choice: string) => {
    setState({ kind: 'choosing' });
    onChoose(card, choice).then(
      () => setState({ kind: 'done', choice }),
      (e: unknown) => setState({ kind: 'error', final: e instanceof TaskCardError && FINAL_CODES.has(e.code) }),
    );
  };

  return (
    <div className="aeaw__task-card" role="group" aria-label={t('widget.taskCard.label')}>
      <div className="aeaw__task-card-choices">
        {choices.map((c) => (
          <button key={c} type="button" className="aeaw__action" disabled={state.kind === 'choosing'} aria-busy={state.kind === 'choosing'} onClick={() => choose(c)}>
            {c}
          </button>
        ))}
      </div>
      <p className="aeaw__task-card-help">{t('widget.taskCard.orWrite')}</p>
      {state.kind === 'error' && <p className="aeaw__field-error" role="alert">{t('widget.taskCard.unavailable')}</p>}
    </div>
  );
}
