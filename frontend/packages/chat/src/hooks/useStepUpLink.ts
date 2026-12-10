import { useEffect, useRef } from 'react';
import { spendStepUp, stepUpTokenOf, STEP_UP_QUERY } from '../services/stepUpService';
import { cacheSession, readDraft, writeDraft } from '../services/composerCache';

type Select = (conversationId: string) => Promise<void>;

/**
 * A SIGN-IN LINK OPENS THE DECISION IT HELD (`?stepUp=<token>`, DESIGN-CONNECTOR-PERSON-MESSAGES section 7), once the person is
 * signed in and ready: the link is spent for this person (`spendStepUp`), the conversation it names is opened, and the decision
 * as they sent it is put in that conversation's composer, where an empty draft does not hold their own words already. Nothing is
 * sent: the person's own send is the decision, a message of their own session (tenet D1). A refused link opens nothing.
 *
 * READ ONCE, and the token is taken off the address whatever the answer, so a reload never spends it again.
 */
export function useStepUpLink(ready: boolean, userArn: string | null, selectConversation: Select): void {
  const taken = useRef(false);
  useEffect(() => {
    if (!ready || !userArn || taken.current) return;
    const token = stepUpTokenOf(window.location.search);
    if (!token) return;
    taken.current = true;
    const url = new URL(window.location.href);
    url.searchParams.delete(STEP_UP_QUERY);
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    void spendStepUp(token).then(async (spent) => {
      if (!spent) return;
      const conversationId = spent.channelArn.split('/channel/')[1] || '';
      const personId = userArn.split('/').pop() || '';
      if (!conversationId) return;
      if (spent.pending && personId && !readDraft(personId, conversationId)?.draft.text) {
        writeDraft(personId, conversationId, { draft: { text: spent.pending, mentions: [] } }, cacheSession());
      }
      await selectConversation(conversationId);
    }).catch(() => undefined);
  }, [ready, userArn, selectConversation]);
}
