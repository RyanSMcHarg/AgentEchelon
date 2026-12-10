/**
 * THE TRANSACTIONAL MAIL FUNCTION, in `Notifications`: sends an invitation's or a registration's sign-in
 * link for the `Conversations` functions that issue it (`lib/transactional-mail.ts`). Invoked directly, by
 * those two functions' roles alone; it is on no API. Answers `{ sent }`.
 */
import { sendTransactionalMail, transactionalMailOf } from './lib/transactional-mail.js';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { aliasAdmits } from './lib/transactional-mail-aliases.js';

export async function handler(event: unknown, context?: { invokedFunctionArn?: string }): Promise<{ sent: boolean }> {
  // The deployment's set, read at runtime from the rows its stacks publish (lib/profile-registry.ts).
  await loadProfileRegistry();
  const mail = transactionalMailOf(event);
  if (!mail) {
    console.warn('[TransactionalMail] refused: not a mail this function sends');
    return { sent: false };
  }
  // ONLY WHAT THE CALLER'S ALIAS SENDS: the grant names the alias, and this is the second layer behind it.
  if (!aliasAdmits(context?.invokedFunctionArn, mail.mail)) {
    console.warn('[TransactionalMail][SecurityEvent] refused: a kind its alias does not send', JSON.stringify({ mail: mail.mail, invoked: context?.invokedFunctionArn?.split(':').slice(6).join(':') ?? '' }));
    return { sent: false };
  }
  try {
    return { sent: await sendTransactionalMail(mail) };
  } catch (err) {
    console.warn('[TransactionalMail] the send failed', { mail: mail.mail, err: (err as { name?: string })?.name || '' });
    return { sent: false };
  }
}
