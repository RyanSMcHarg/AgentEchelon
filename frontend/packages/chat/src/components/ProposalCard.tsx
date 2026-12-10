/**
 * THE CONFIRMATION CARD (ADR-061 decision 8, rule 8; DESIGN-ASSISTANT-MEETINGS B.2): what an assistant proposed and the
 * person it is addressed to confirms or declines. Rendered under the targeted message that carries the proposal's
 * handle on its Metadata, which only that person receives. Nothing happens until they answer: the server performs the
 * act, once, for them alone.
 *
 * A reminder (`send_nudge`) asks for the invitee's email address, because the platform stores none (K2); it is sent
 * with the answer and used for that one email. A request for a person (`request_person`) is decided first, by the apply
 * endpoint, which claims the proposal once and invokes nothing; only an applied decision sends the person's own `/person`
 * message (WT28), which the router acts on as on a typed one. A call (`request_call`) is confirmed the same way: decided first,
 * then the person's own message mentioning the member with the call directive (SPEC-TELEPHONY FR9). Every state is a settled, localized line, never a raw error, and the
 * outcome is announced in a `status` region without taking focus.
 */
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { decideProposal, ProposalError, type ProposalAnswer, type ProposalDecision } from '../services/proposalService';

export interface ProposalCardProps {
  proposal: { id: string; op: string; expiresAt: number; callee?: string };
  /** Opens a conversation by its id, for a proposal that opened one. */
  /**
   * Sends `/person` as the signed-in person, in the conversation the card is in: the act a `request_person` confirm is.
   * Absent, such a card cannot be confirmed here.
   */
  onRequestPerson?: () => Promise<void>;
  /**
   * Sends the person's own message asking for a call to the member, in the conversation the card is in: the act a
   * `request_call` confirm is. Rejects with `CALLEE_GONE` when the member is no longer in the conversation.
   */
  onRequestCall?: (callee: string) => Promise<void>;
  onOpenConversation?: (conversationId: string) => void;
  /** Injected in tests. */
  decide?: typeof decideProposal;
  now?: () => number;
}

type CardState =
  | { kind: 'open' }
  | { kind: 'deciding' }
  | { kind: 'done'; answer: ProposalAnswer }
  | { kind: 'error'; code: string; final: boolean };

/** Codes after which the proposal cannot be answered again. */
// The conversation access refusals (`NOT_A_MEMBER`, `NOT_CLEARED`, `CLASSIFICATION_UNREADABLE`, `NOT_A_PERSON_SESSION`)
// are final; `UNAVAILABLE` is an outage, so the card stays open to try again.
const FINAL_CODES = new Set(['PROPOSAL_DECIDED', 'PROPOSAL_EXPIRED', 'PROPOSAL_UNKNOWN', 'NOT_ADDRESSEE', 'NOT_A_PERSON', 'ROLE_NOT_HELD', 'NOT_A_MEMBER', 'ARCHIVED', 'ALREADY_NUDGED', 'INVITATION_NOT_PENDING',
  'NOT_CLEARED', 'CLASSIFICATION_UNREADABLE', 'NOT_A_PERSON_SESSION', 'NOT_HOST_OR_MODERATOR', 'NO_ACTIVE_MEETING', 'NOT_PERMITTED']);

export function ProposalCard({ proposal, onOpenConversation, onRequestPerson, onRequestCall, decide = decideProposal, now = Date.now }: ProposalCardProps) {
  const { t, i18n } = useTranslation();
  const addressId = useId();
  const helpId = useId();
  const [state, setState] = useState<CardState>({ kind: 'open' });
  /** The applied answer of a request whose act is still to be sent, so a retry sends the act alone. */
  const appliedRef = useRef<ProposalAnswer | null>(null);
  const [address, setAddress] = useState('');
  const asksAddress = proposal.op === 'send_nudge';
  const expired = proposal.expiresAt * 1000 <= now();

  const answer = async (decision: ProposalDecision) => {
    if (decision === 'apply' && asksAddress && !address.trim()) {
      setState({ kind: 'error', code: 'ADDRESS_INVALID', final: false });
      return;
    }
    setState({ kind: 'deciding' });
    if (decision === 'apply' && (proposal.op === 'request_person' || proposal.op === 'request_call')) {
      // THE PROPOSAL IS DECIDED FIRST, AND THE ACT FOLLOWS ONLY AN APPLIED DECISION. The server claims a proposal once, so a card
      // that is decided, expired or not the caller's acts never, and no card asks for a second call or a second person. A refusal
      // is said as the refusal it is. Once applied, the act is the person's own message (`/person`, or the call's), and a send
      // that failed is tried again from the card without deciding again.
      let recorded = appliedRef.current;
      if (!recorded) {
        try {
          recorded = await decide(proposal.id, 'apply');
        } catch (err) {
          const code = err instanceof ProposalError ? err.code : 'generic';
          setState({ kind: 'error', code, final: FINAL_CODES.has(code) });
          return;
        }
        if (!recorded.applied) {
          setState({ kind: 'done', answer: recorded });
          return;
        }
        appliedRef.current = recorded;
      }
      try {
        if (proposal.op === 'request_person') {
          if (!onRequestPerson) throw new ProposalError('generic', 'no conversation to send in');
          await onRequestPerson();
        } else {
          if (!onRequestCall || !proposal.callee) throw new ProposalError('generic', 'no conversation to send in');
          await onRequestCall(proposal.callee);
        }
      } catch (err) {
        const gone = err instanceof ProposalError && err.code === 'CALLEE_GONE';
        const code = proposal.op === 'request_person' ? 'PERSON_NOT_SENT' : gone ? 'CALLEE_GONE' : 'CALL_NOT_SENT';
        setState({ kind: 'error', code, final: gone });
        return;
      }
      setState({ kind: 'done', answer: recorded });
      return;
    }
    try {
      const result = await decide(proposal.id, decision, decision === 'apply' && asksAddress ? address.trim() : undefined);
      setState({ kind: 'done', answer: result });
    } catch (err) {
      const code = err instanceof ProposalError ? err.code : 'generic';
      setState({ kind: 'error', code, final: FINAL_CODES.has(code) });
    }
  };

  const errorLine = (code: string) => t(`proposal.error.${code}`, { defaultValue: t('proposal.error.generic') });
  const time = new Intl.DateTimeFormat(i18n.language || undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(proposal.expiresAt * 1000));

  let status = '';
  if (state.kind === 'done') {
    if (state.answer.declined) status = t('proposal.declined');
    else if (proposal.op === 'send_nudge' && state.answer.sent === false) status = t('proposal.appliedNotSent');
    else status = t(`proposal.applied.${proposal.op}`, { defaultValue: t('proposal.applied.send_nudge') });
  } else if (state.kind === 'error') status = errorLine(state.code);
  else if (expired) status = t('proposal.error.PROPOSAL_EXPIRED');

  const settled = state.kind === 'done' || (state.kind === 'error' && state.final) || expired;
  const deciding = state.kind === 'deciding';
  const opened = state.kind === 'done' && typeof state.answer.channelArn === 'string' ? state.answer.channelArn.split('/').pop() : undefined;

  return (
    <div className="proposal-card" role="group" aria-label={t('proposal.label')} data-op={proposal.op} data-state={state.kind}>
      {!settled && (
        <>
          {asksAddress && (
            <div className="proposal-card-field">
              <label htmlFor={addressId}>{t('proposal.address')}</label>
              <input
                id={addressId}
                type="email"
                autoComplete="off"
                value={address}
                aria-describedby={helpId}
                aria-invalid={state.kind === 'error' && state.code === 'ADDRESS_INVALID' ? true : undefined}
                onChange={(e) => setAddress(e.target.value)}
                disabled={deciding}
              />
              <span id={helpId} className="proposal-card-help">{t('proposal.addressHelp')}</span>
            </div>
          )}
          <div className="proposal-card-actions">
            <button type="button" className="btn btn-primary" onClick={() => void answer('apply')} disabled={deciding} aria-busy={deciding || undefined}>
              {deciding ? t('proposal.deciding') : t('proposal.apply')}
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => void answer('decline')} disabled={deciding}>
              {t('proposal.decline')}
            </button>
          </div>
          <span className="proposal-card-expiry">{t('proposal.expiresAt', { time })}</span>
        </>
      )}
      <div role="status" className="proposal-card-status">{status}</div>
      {opened && onOpenConversation && (
        <button type="button" className="btn btn-secondary" onClick={() => onOpenConversation(opened)}>{t('proposal.openConversation')}</button>
      )}
    </div>
  );
}
