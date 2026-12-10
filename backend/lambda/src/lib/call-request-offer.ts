/**
 * THE ASSISTANT'S HALF OF A CALL (SPEC-TELEPHONY FR9): the `propose_call` tool. The assistant proposes a call between the person it
 * answers and one other member of the conversation; that person confirms. The tool EXECUTES NOTHING and holds no telephony
 * credential: it records a `request_call` proposal addressed to the person who asked and posts them its confirmation card,
 * privately (a targeted message, ADR-036).
 *
 * The confirmation is the person's own message, mentioning the member, with a `notify.call` directive, which their chat app sends on
 * confirm as the call button does. The notification bridge acts on it exactly as on a typed one (`callChannelNotification`):
 * membership, clearance, the type's relays and each party's consent are all checked there, at the call. So the proposal adds no
 * path that dials anyone. The apply endpoint claims the proposal once and invokes nothing (`proposals-api.ts`), and the card sends
 * the message only after that answer is applied, so one card asks for one call.
 *
 * Offered only on a person's turn in a conversation whose type relays `call`. Every read and write is passed in, so the rules
 * are tested without a service.
 */
import { relaysOf } from '../../../lib/config/conversation-types';
import { PERSON_ASKER, proposalRecordOf, type ProposalCard, type ProposalRecord } from './proposals.js';
import { personIdFromArn } from './person-arn.js';

/** The tool's name, as the loop offers it and a pack's intent names it. */
export const CALL_REQUEST_TOOL = 'propose_call';

/** An AppInstanceUser id, the only form a callee is named in. */
const MEMBER_ID = /^[A-Za-z0-9_.@:+=-]{1,128}$/;

export interface CallRequestTurn {
  channelArn: string;
  /** The person whose message the turn answers: the proposal's addressee and the call's caller, who alone may confirm it. */
  requesterArn: string;
  classification: string;
  /** The request's message id, which keys the proposal's run. */
  correlationId: string;
}

export interface CallRequestOfferDeps {
  writeProposal: (record: ProposalRecord) => Promise<void>;
  /** The card's words, from the assistant's `request-call-proposal` template. */
  cardText: () => Promise<string>;
  postCard: (args: { content: string; to: string; card: ProposalCard }) => Promise<void>;
  /** Whether the member is a member of the conversation now. */
  isMember: (memberId: string) => Promise<boolean>;
  now?: () => number;
}

/** Whether a call is offered in a conversation of this type: its type relays `call`. */
export function callRequestOffered(conversationType: string | undefined): boolean {
  return relaysOf(conversationType).includes('call');
}

/** Record the proposal and post its card. What is returned is the tool's result, which the model reads. */
export async function offerCallRequest(turn: CallRequestTurn, input: Record<string, unknown>, deps: CallRequestOfferDeps): Promise<Record<string, unknown>> {
  const callee = typeof input.member === 'string' ? input.member.trim() : '';
  if (!MEMBER_ID.test(callee) || callee === personIdFromArn(turn.requesterArn)) {
    return { error: 'name one other member of this conversation to call, by their member id' };
  }
  if (!(await deps.isMember(callee).catch(() => false))) return { error: 'that person is not a member of this conversation, so nothing was offered' };
  const content = (await deps.cardText()).trim();
  if (!content) return { error: 'the confirmation card has no words configured, so nothing was offered; tell the person they can use the call button' };
  const now = Math.floor((deps.now ?? Date.now)() / 1000);
  const { record, card } = proposalRecordOf({
    channelArn: turn.channelArn, addresseeArn: turn.requesterArn, now,
    fields: {
      op: 'request_call', classification: turn.classification, addressedAs: PERSON_ASKER,
      workflow: 'request', step: CALL_REQUEST_TOOL, runKey: turn.correlationId, draft: '', callee,
    },
  });
  await deps.writeProposal(record);
  await deps.postCard({ content, to: turn.requesterArn, card });
  return {
    offered: true,
    next: 'The confirmation card is posted privately to the person who asked. No call is placed until they confirm it. '
      + 'Do not call this again in this reply. End your reply by asking whether they want the call placed.',
  };
}
