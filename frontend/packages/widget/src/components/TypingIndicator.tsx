/**
 * The assistant is working: three pulsing dots under its name, announced once as a status. Shown the moment a
 * person sends, before the first server event (`useConversation`).
 */
import { useTranslation } from 'react-i18next';

export function TypingIndicator({ name }: { name: string }) {
  const { t } = useTranslation();
  return (
    <div className="aeaw__typing" role="status" aria-label={t('widget.typing', { name })}>
      <span className="aeaw__typing-name" aria-hidden="true">{name}</span>
      <TypingDots />
    </div>
  );
}

export function TypingDots() {
  return (
    <span className="aeaw__dots" aria-hidden="true">
      <span className="aeaw__dot" />
      <span className="aeaw__dot" />
      <span className="aeaw__dot" />
    </span>
  );
}
