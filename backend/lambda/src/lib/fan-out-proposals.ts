/**
 * WHAT A FAN-OUT HANDS OUT IS A PROPOSAL A PERSON CONFIRMS (DESIGN-MULTI-AGENT-STRANDS-RUNTIME, "Handoffs out of a fan-out").
 *
 * A leaf acts on nothing. Anything its result would change outside the fan-out comes back as a typed proposal in its
 * structured result, and the collate step hands each one here. This module records it as an ordinary proposal record in the
 * token store (`lib/proposals.ts`), carrying the leaf it came from (`origin`), and posts its confirmation card, privately, to
 * the one person the step names, as the orchestrating assistant on that assistant's own session. Nothing here performs an act:
 * the act runs only when that person applies the card at the apply endpoint (`proposals-api.ts`), which holds the grant the
 * assistant does not, claims the proposal once, and records the outcome on the record and its audit line.
 *
 * ONLY A DECLARED OP IS OFFERED. A proposal's `kind` is one of the ops a leaf may propose (`FAN_OUT_PROPOSAL_OPS`), with its
 * typed payload held to the rules every proposal is held to (`proposalDraftRefusal`: no link, no handle, no address). Every
 * other kind, and every payload that fails its rule, is refused: written to the audit log with the leaf it came from and
 * returned to the caller for the ledger, and never acted on.
 *
 * THE AUDIT CHAIN. `fan_out_leaves (fan_out_id, leaf_key)` names the leaf; the proposal record carries the same pair as
 * `origin`; the `fan_out_proposal_offered` line names the proposal by its audit id (`proposalIdOf`, the hash of its handle);
 * the apply endpoint's `proposal_decided` or `proposal_refused` line carries that id, the pair, who decided and what the act
 * answered (`actResult`, also written on the record). One query over the leaf's pair walks leaf, proposal, decision and act.
 */
import { CONVERSATION_TYPES } from '../../../lib/config/conversation-types';
import { sendChannelMessage } from './chime/send.js';
import { personIdFromArn } from './person-arn.js';
import { personRequestOffered } from './person-request-offer.js';
import { callRequestOffered } from './call-request-offer.js';
import {
  PERSON_ASKER, proposalDraft, proposalDraftRefusal, proposalIdOf, proposalRecordOf, writeProposal,
  type ProposalCard, type ProposalFields, type ProposalRecord,
} from './proposals.js';

type Sender = { send(command: unknown): Promise<any> };

/** One proposal a leaf's structured result carries. */
export interface LeafProposal { kind: string; payload: unknown }

/**
 * THE OPS A LEAF MAY PROPOSE, each addressed to the person the turn answers (`request:asker`), with the template that words
 * its card. `send_nudge` is addressed to an invitation's inviter and `add_to_meeting` to a meeting's host, which a fan-out does
 * not name, so a leaf never proposes either.
 */
export const FAN_OUT_PROPOSAL_OPS = {
  open_conversation: 'open-conversation-proposal',
  request_person: 'request-person-proposal',
  request_call: 'request-call-proposal',
} as const;
export type FanOutProposalOp = keyof typeof FAN_OUT_PROPOSAL_OPS;

/** The most proposals one leaf's result offers; the rest are refused. */
export const FAN_OUT_PROPOSALS_PER_LEAF = 3;

/** Why a leaf's proposal was not offered. */
export type FanOutProposalRefusal =
  | 'unknown-kind' | 'too-many' | 'payload' | 'link' | 'handle' | 'address'
  | 'not-offered-here' | 'not-a-member' | 'no-card-words' | 'no-store' | 'failed';

/** An AppInstanceUser id, the only form a callee is named in. */
const MEMBER_ID = /^[A-Za-z0-9_.@:+=-]{1,128}$/;

const isFanOutOp = (k: unknown): k is FanOutProposalOp => typeof k === 'string' && Object.prototype.hasOwnProperty.call(FAN_OUT_PROPOSAL_OPS, k);
const plain = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);

/**
 * The typed fields one proposal's payload gives its record, or why it gives none. Pure: the only rules are the declared types,
 * the conversation's own type, and the draft rule every proposal is held to.
 */
export function leafProposalFieldsOf(
  kind: FanOutProposalOp, payload: unknown, ctx: { conversationType?: string; askerArn: string },
): { fields: Pick<ProposalFields, 'draft' | 'conversationType' | 'callee'>; values: Record<string, string> } | { refused: FanOutProposalRefusal } {
  const p = plain(payload ?? {});
  if (!p) return { refused: 'payload' };
  if (kind === 'open_conversation') {
    const type = typeof p.conversationType === 'string' ? p.conversationType : '';
    if (!type || !CONVERSATION_TYPES[type]) return { refused: 'payload' };
    const label = typeof p.label === 'string' ? proposalDraft(p.label, 'open_conversation') : '';
    const refusal = label ? proposalDraftRefusal(label) : undefined;
    if (refusal && refusal !== 'empty') return { refused: refusal };
    return { fields: { draft: label, conversationType: type }, values: label ? { draft: label } : {} };
  }
  if (kind === 'request_person') {
    if (Object.keys(p).length > 0) return { refused: 'payload' };
    if (!personRequestOffered(ctx.conversationType)) return { refused: 'not-offered-here' };
    return { fields: { draft: '' }, values: {} };
  }
  const callee = typeof p.member === 'string' ? p.member.trim() : '';
  if (!MEMBER_ID.test(callee) || callee === personIdFromArn(ctx.askerArn) || Object.keys(p).some((k) => k !== 'member')) return { refused: 'payload' };
  if (!callRequestOffered(ctx.conversationType)) return { refused: 'not-offered-here' };
  return { fields: { draft: '', callee }, values: {} };
}

export interface FanOutProposalsDeps {
  /** The orchestrating assistant's messaging client, on its own vended session: the card is posted as that assistant. */
  messaging: Sender;
  /** The token store and its table; without both, nothing is offered. */
  doc?: Sender;
  table?: string;
  /**
   * The card's words: the named template (`FAN_OUT_PROPOSAL_OPS`) the orchestrating assistant says, rendered with `values`,
   * in its own language (ADR-062). Empty means the card has no words, and nothing is offered.
   */
  cardText?: (args: { template: string; values: Record<string, string>; copy?: unknown }) => Promise<string>;
  /** `request_call`: whether the member is in the conversation now; without it, no call is offered. */
  isMember?: (memberId: string) => Promise<boolean>;
  now?: () => number;
  /** The audit sink; the log by default. */
  audit?: (line: Record<string, unknown>) => void;
}

/**
 * Record each of a leaf's proposals and post its card to the person the step names, or refuse it. Never performs an act.
 */
export async function offerFanOutProposals(input: {
  fanOutId: string;
  leafKey: string;
  channelArn: string;
  classification: string;
  /** The orchestrating assistant, who posts the card as itself. */
  assistantBotArn: string;
  /** The person the step names (the turn's asker), as an AppInstanceUser ARN: the only one who may apply it. */
  addresseeArn: string;
  proposals: LeafProposal[];
  /** The turn's copy, handed to `cardText` so the card is worded in the assistant's voice and language. */
  copy?: unknown;
  /** The conversation's declared type, which decides whether a person or a call may be proposed in it. */
  conversationType?: string;
}, deps: FanOutProposalsDeps): Promise<{ offered: Array<{ handle: string; kind: string }>; refused: Array<{ kind: string; reason: string }> }> {
  const audit = deps.audit ?? ((line) => console.log(JSON.stringify(line)));
  const offered: Array<{ handle: string; kind: string }> = [];
  const refused: Array<{ kind: string; reason: string }> = [];
  const origin = { fanOutId: input.fanOutId, leafKey: input.leafKey };
  const refuse = (kind: unknown, reason: FanOutProposalRefusal) => {
    const k = typeof kind === 'string' ? kind.slice(0, 64) : 'unknown';
    refused.push({ kind: k, reason });
    audit({ _auditEvent: 'fan_out_proposal_refused', ...origin, kind: k, reason, channelArn: input.channelArn });
  };
  const list = Array.isArray(input.proposals) ? input.proposals : [];
  // THE CAP COUNTS DECLARED OPS: a refused unknown kind takes no place a declared one could have.
  let declared = 0;
  for (const proposal of list) {
    const kind = (proposal as { kind?: unknown })?.kind;
    if (!isFanOutOp(kind)) { refuse(kind, 'unknown-kind'); continue; }
    if (++declared > FAN_OUT_PROPOSALS_PER_LEAF) { refuse(kind, 'too-many'); continue; }
    if (!deps.doc || !deps.table || !input.addresseeArn.includes('/user/')) { refuse(kind, 'no-store'); continue; }
    const typed = leafProposalFieldsOf(kind, (proposal as { payload?: unknown }).payload, { conversationType: input.conversationType, askerArn: input.addresseeArn });
    if ('refused' in typed) { refuse(kind, typed.refused); continue; }
    if (kind === 'request_call' && !(deps.isMember && await deps.isMember(typed.fields.callee!).catch(() => false))) { refuse(kind, 'not-a-member'); continue; }
    const content = ((await deps.cardText?.({ template: FAN_OUT_PROPOSAL_OPS[kind], values: typed.values, copy: input.copy }).catch(() => '')) ?? '').trim();
    if (!content) { refuse(kind, 'no-card-words'); continue; }
    const now = Math.floor((deps.now ?? Date.now)() / 1000);
    const made = proposalRecordOf({
      channelArn: input.channelArn, addresseeArn: input.addresseeArn, now,
      fields: {
        op: kind, classification: input.classification, addressedAs: PERSON_ASKER,
        workflow: 'fan-out', step: input.leafKey, runKey: input.fanOutId, origin, ...typed.fields,
      } as ProposalFields,
    });
    try {
      await writeProposal(deps.doc, deps.table, made.record as ProposalRecord);
      await postCard(deps.messaging, { channelArn: input.channelArn, botArn: input.assistantBotArn, to: input.addresseeArn, content, card: made.card });
    } catch (err) {
      console.error('[FanOutProposals] a proposal could not be offered', { kind, err: (err as { name?: string })?.name });
      refuse(kind, 'failed');
      continue;
    }
    offered.push({ handle: made.token, kind });
    audit({
      _auditEvent: 'fan_out_proposal_offered', ...origin, proposalId: proposalIdOf(made.token), op: kind,
      channelArn: input.channelArn, addressee: input.addresseeArn, expiresAt: made.card.expiresAt,
    });
  }
  return { offered, refused };
}

/** PRIVATELY, to that one person (ADR-036): the card's handle reaches no one else. */
async function postCard(messaging: Sender, a: { channelArn: string; botArn: string; to: string; content: string; card: ProposalCard }): Promise<void> {
  await sendChannelMessage(messaging, {
    ChannelArn: a.channelArn, Content: a.content, ChimeBearer: a.botArn,
    Target: [{ MemberArn: a.to }],
    Metadata: { botResponse: true, respPhase: 'final', targetedSender: a.to, proposal: a.card },
  } as never);
}
