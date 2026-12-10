/**
 * THE ASSISTANT'S HALF OF "GET ME A PERSON" (WT28, ADR-061 decision 8): the `propose_person` tool. The assistant proposes
 * bringing a person into the conversation; the person it answers confirms. The tool EXECUTES NOTHING: it records a
 * `request_person` proposal addressed to the person who asked and posts them its confirmation card, privately (a targeted
 * message, ADR-036).
 *
 * The confirmation is the person's own `/person` message. The card's confirm sends `/person` from the person's chat app, as
 * the "Get a person" button does, and the router acts on it exactly as on a typed one (the type's `escalation` role, added by
 * the classification's creator), so the proposal adds no path that brings anyone in. The apply endpoint claims the proposal
 * once and invokes nothing (`proposals-api.ts`), and the card sends `/person` only after that answer is applied.
 *
 * Offered only on a person's turn in a conversation whose type declares `escalation`, the one place `/person` brings someone
 * in. Every read and write is passed in, so the rules are tested without a service.
 */
import { CONVERSATION_TYPES } from '../../../lib/config/conversation-types';
import { PERSON_ASKER, proposalRecordOf, type ProposalCard, type ProposalRecord } from './proposals.js';

/** The tool's name, as the loop offers it and a pack's intent names it. */
export const PERSON_REQUEST_TOOL = 'propose_person';

/** The one message the card's confirm sends, as the person: the declared chat command (`isPersonCommand`). */
export const PERSON_COMMAND = '/person';

export interface PersonRequestTurn {
  channelArn: string;
  /** The person whose message the turn answers: the proposal's addressee, who alone may confirm it. */
  requesterArn: string;
  classification: string;
  /** The request's message id, which keys the proposal's run. */
  correlationId: string;
}

export interface PersonRequestOfferDeps {
  writeProposal: (record: ProposalRecord) => Promise<void>;
  /** The card's words, from the assistant's `request-person-proposal` template. */
  cardText: () => Promise<string>;
  postCard: (args: { content: string; to: string; card: ProposalCard }) => Promise<void>;
  now?: () => number;
}

/** Whether `/person` brings someone into a conversation of this type: its type declares an `escalation` role. */
export function personRequestOffered(conversationType: string | undefined): boolean {
  return !!conversationType && !!CONVERSATION_TYPES[conversationType]?.escalation?.role;
}

/** Record the proposal and post its card. What is returned is the tool's result, which the model reads. */
export async function offerPersonRequest(turn: PersonRequestTurn, deps: PersonRequestOfferDeps): Promise<Record<string, unknown>> {
  const content = (await deps.cardText()).trim();
  if (!content) return { error: 'the confirmation card has no words configured, so nothing was offered; tell the person they can send /person themselves' };
  const now = Math.floor((deps.now ?? Date.now)() / 1000);
  const { record, card } = proposalRecordOf({
    channelArn: turn.channelArn, addresseeArn: turn.requesterArn, now,
    fields: {
      op: 'request_person', classification: turn.classification, addressedAs: PERSON_ASKER,
      workflow: 'request', step: PERSON_REQUEST_TOOL, runKey: turn.correlationId, draft: '',
    },
  });
  await deps.writeProposal(record);
  await deps.postCard({ content, to: turn.requesterArn, card });
  return {
    offered: true,
    next: 'The confirmation card is posted privately to the person who asked. Nobody is brought in until they confirm it. '
      + 'Do not call this again in this reply. End your reply by asking whether they want a person brought in.',
  };
}
