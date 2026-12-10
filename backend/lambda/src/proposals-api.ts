/**
 * THE APPLY ENDPOINT OF A PROPOSAL (ADR-061 decision 8, rule 8; DESIGN-ASSISTANT-MEETINGS B.2): `POST /proposals/apply`.
 *
 * An agent step that proposes drafts its proposal and executes nothing; the processor records it in the token store
 * (`lib/proposals.ts`) and offers it to the one person it is addressed to as a confirmation card. That person applies
 * or declines it here, and this function performs the act, holding the grant the assistant does not.
 *
 * A person route on `PersonApi`, behind the edge authorizer. The body is `{ proposal, decision, address? }`: the card's
 * handle, `apply` or `decline`, and for a reminder the address the inviter types, used for that one email and stored
 * nowhere (K2). In this order, and nothing later runs when anything earlier refuses:
 *
 *  1. The caller is an ordinary signed-in person (`callerPerson`): a guest, a host
 *     assertion and an assistant's session resolve to nobody, so an assistant can never confirm its own proposal.
 *  2. The proposal is a `proposal` record, addressed to this caller (`personArn`), undecided and unexpired
 *     (`proposalRefusal`). Another member is refused here and again by the consuming update, whose condition names
 *     the addressee.
 *  3. The caller still reaches the conversation (`lib/conversation-access.ts`): a current member, proven bearing the
 *     caller so the Amazon Chime SDK refuses a conversation they left, and cleared for its classification tag, which
 *     is the proposal's. A conversation an `open_conversation` proposal opens is created at that same classification
 *     (the typed creator of the proposal's classification refuses any other), so the caller's clearance reaches the
 *     conversation it opens as well as the one it concerns. Not archived.
 *  4. The caller is still the person the step addressed them as: the holder of the participant role, read from the
 *     context row's holdings at apply time (`holdersByRole`, never Metadata), or the invitation's inviter, which the
 *     invitations function reads from the invitation's record before it sends anything.
 *  5. The proposal is claimed once (`redeemToken`, single-use, matched to the addressee, `decision: applying`), so a
 *     second apply, or an apply racing a decline, is refused by the store.
 *  6. The act: `send_nudge` asks the invitations function to remind the invitee, once (`nudgeOperation`);
 *     `open_conversation` asks the conversation's classification's typed creator to open the declared type for the
 *     caller, recording them as its creator (`confirmedBy`), who holds each `{ creator: true }` participant role.
 *     `add_to_meeting` asks the same creator to add the people it names to the meeting's own conversation alone, once the
 *     caller is still the meeting's host or a moderator of its room or its conversation, read live (`meetingAdderRefusal`).
 *     `request_person` asks nothing: its act is the caller's own `/person` message, which their chat app sends once this answer is applied.
 *     `request_call` asks nothing either: its act is the caller's own message with a `notify.call` directive mentioning the
 *     member, which their chat app sends once this answer is applied and the notification bridge acts on as on a typed one (FR9).
 *     The claim in step 5 is what makes one card one act: a second apply is refused `PROPOSAL_DECIDED` and the card sends nothing.
 *  7. The outcome, as the act answered: `applied` once it was done; a refusal releases the claim, so the proposal is
 *     undecided and its addressee may apply it again; an act that did not answer is released where asking again cannot
 *     do it twice (a reminder) and recorded `failed` otherwise (an opening).
 *
 * A decline consumes the proposal the same way and does nothing else. Every decision is logged as an audit line with
 * the op, the conversation and who decided, never the draft or an address.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { callerPerson } from './lib/auth.js';
import { callerReachesConversation, refusalAnswer } from './lib/conversation-access.js';
import { defaultProfileRegistry as profiles } from '../../lib/profile-registry';
import { responder, originsFrom, DEV_ORIGIN, type HttpResult } from './lib/http-response.js';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { holdersByRole } from './lib/participant-roles.js';
import { userArnFor } from './lib/person-arn.js';
import { redeemToken } from './lib/tokens.js';
import { spendStepUp, STEP_UP_SPEND_ROUTE } from './step-up-spend.js';
import { MEETING_ADDER, proposalIdOf, proposalRefusal, readProposal, releaseProposal, settleProposal, type ProposalRecord } from './lib/proposals.js';
import { meetingAdmitsAddedPeople, storedInvites } from './lib/meeting-invites.js';
import { isHostOrModerator } from './lib/meeting-host.js';
import { personIdFromArn } from './lib/person-arn.js';
import { loadProfileRegistry } from '../../lib/profile-registry';

type Sender = { send(command: unknown): Promise<any> };

export const PROPOSAL_APPLY_ROUTE = '/proposals/apply';

const http = responder({ origin: { allow: originsFrom(process.env.ALLOWED_ORIGIN, DEV_ORIGIN) }, methods: 'POST,OPTIONS' });
const ADDRESS = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

export interface ProposalsDeps {
  doc?: Sender;
  messaging?: Sender;
  lambda?: Sender;
  tokensTable?: string;
  contextTable?: string;
  appInstanceArn?: string;
  /** The invitations function, which sends a confirmed reminder (`nudge`). */
  invitationsFunction?: string;
  /** The typed creator of a classification, by its fixed name (`typedCreatorName`); empty where none is configured. */
  creatorOf?: (classification: string) => string;
  now?: () => number;
}

let defaultDoc: Sender | null = null;
let defaultMessaging: Sender | null = null;
let defaultLambda: Sender | null = null;
const docOf = (d: ProposalsDeps): Sender => d.doc ?? (defaultDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }));
const messagingOf = (d: ProposalsDeps): Sender => d.messaging ?? (defaultMessaging ??= chimeMessagingClient({}));
const lambdaOf = (d: ProposalsDeps): Sender => d.lambda ?? (defaultLambda ??= new LambdaClient({}));
const env = (d: ProposalsDeps) => ({
  tokensTable: d.tokensTable ?? process.env.TOKENS_TABLE ?? '',
  contextTable: d.contextTable ?? process.env.CHANNEL_CONTEXT_TABLE ?? '',
  appInstanceArn: d.appInstanceArn ?? process.env.APP_INSTANCE_ARN ?? '',
  invitationsFunction: d.invitationsFunction ?? process.env.INVITATIONS_FUNCTION ?? '',
  // THE TYPED CREATOR'S FIXED NAME, by its pattern (`typedCreatorName`): set by the stack, the classification filled here.
  creatorOf: d.creatorOf ?? ((classification: string) => (process.env.TYPED_CREATOR_NAME_PATTERN || '').replace('{classification}', classification)),
});
const refuse = (status: number, code: string, message: string): HttpResult => http.error(status, message, undefined, code);
const nameOf = (err: unknown): string => (err as { name?: string })?.name || '';

function bodyOf(event: any): Record<string, unknown> | null {
  try {
    const raw = typeof event?.body === 'string' ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : event?.body;
    const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * THE MEETING AN `add_to_meeting` PROPOSAL ADDS TO, read now: still its room's meeting, still running, still taking people
 * from outside its room, and the caller still its host or a moderator of its room or its own conversation. Returns the
 * room it was started from, or the refusal.
 */
async function meetingAdderRefusal(record: ProposalRecord, callerArn: string, d: ProposalsDeps): Promise<{ roomArn: string } | { refused: HttpResult }> {
  const { contextTable } = env(d);
  const meetingArn = record.meetingChannelArn || '';
  if (!contextTable || !meetingArn) return { refused: refuse(503, 'PROPOSALS_UNAVAILABLE', 'the meeting could not be read') };
  const read = async (channelArn: string) => (await docOf(d).send(new GetCommand({
    TableName: contextTable, Key: { channelArn }, ConsistentRead: true,
    ProjectionExpression: 'channelArn, conversationType, meetingOf, meetingConversation, activeMeeting',
  })))?.Item;
  const meetingRow = await read(meetingArn);
  const roomArn = typeof meetingRow?.meetingOf === 'string' ? meetingRow.meetingOf : '';
  const roomRow = roomArn ? await read(roomArn) : undefined;
  if (!roomArn || roomRow?.meetingConversation?.channelArn !== meetingArn || !meetingRow?.activeMeeting?.meetingId) {
    return { refused: refuse(409, 'NO_ACTIVE_MEETING', 'the meeting this proposal adds people to is no longer running') };
  }
  if (!meetingAdmitsAddedPeople(meetingRow as never)) return { refused: refuse(403, 'NOT_PERMITTED', 'this meeting does not take people from outside its conversation') };
  // THE PROPOSAL WAS OFFERED IN THE ROOM OR IN THE MEETING'S OWN CONVERSATION, never anywhere else.
  if (record.channelArn !== roomArn && record.channelArn !== meetingArn) return { refused: refuse(403, 'NOT_PERMITTED', 'the proposal does not concern this meeting') };
  // THE SAME RULE THAT ENDS THE MEETING (`isHostOrModerator`): its host, or a moderator of either conversation, read live.
  const may = await isHostOrModerator(meetingRow.activeMeeting, { personId: personIdFromArn(callerArn) ?? '', personArn: callerArn }, { roomArn, meetingArn }, messagingOf(d));
  if (!may) return { refused: refuse(403, 'NOT_HOST_OR_MODERATOR', "only the meeting's host or a moderator can add people to it") };
  return { roomArn };
}

/** Whether the caller is still the person the step addressed them as, read now (rule 8). Undefined when they are. */
async function addresseeRefusal(record: ProposalRecord, callerArn: string, d: ProposalsDeps): Promise<HttpResult | undefined> {
  if (record.addressedAs === MEETING_ADDER) {
    const checked = await meetingAdderRefusal(record, callerArn, d);
    return 'refused' in checked ? checked.refused : undefined;
  }
  if (!record.addressedAs.startsWith('participantRole:')) return undefined;
  const role = record.addressedAs.slice('participantRole:'.length);
  const { contextTable } = env(d);
  if (!contextTable) return refuse(503, 'PROPOSALS_UNAVAILABLE', 'the conversation\'s participant roles could not be read');
  const row = (await docOf(d).send(new GetCommand({
    TableName: contextTable, Key: { channelArn: record.channelArn }, ProjectionExpression: 'conversationType, participantRoles', ConsistentRead: true,
  })))?.Item;
  const holders = holdersByRole(row?.participantRoles, typeof row?.conversationType === 'string' ? row.conversationType : null, [callerArn]);
  if (!(holders[role] ?? []).includes(callerArn)) return refuse(403, 'ROLE_NOT_HELD', 'this proposal is for the holder of a participant role you no longer hold');
  return undefined;
}

/** Invoke a function synchronously and read its answer. */
async function invoke(d: ProposalsDeps, functionName: string, payload: unknown): Promise<Record<string, any>> {
  const res = await lambdaOf(d).send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(payload)) }));
  if (res.FunctionError) throw new Error(`the act failed: ${res.FunctionError}`);
  return JSON.parse(Buffer.from(res.Payload ?? []).toString() || '{}');
}

/**
 * WHETHER AN ACT MAY BE ASKED FOR AGAIN AFTER AN ANSWER THAT SAYS NOTHING OF ITS OUTCOME (an invoke that threw): a reminder
 * is sent at most once per invitation by the invitations function's own condition (`nudgedAt`), so asking again cannot
 * send a second; a conversation the creator was asked to open may already be open, so it is not asked for again.
 */
const ACT_REPEATABLE: Record<ProposalRecord['op'], boolean> = { send_nudge: true, open_conversation: false, add_to_meeting: true, request_person: true, request_call: true };

/**
 * Perform the act a proposal names, for the person who applied it. `done` is true only when the act was done; a refusal
 * from the function asked, or a missing configuration, is an act that did not happen.
 */
async function performAct(record: ProposalRecord, callerArn: string, address: string, d: ProposalsDeps): Promise<{ result: HttpResult; done: boolean }> {
  const notDone = (result: HttpResult) => ({ result, done: false });
  const e = env(d);
  if (record.op === 'send_nudge') {
    if (!e.invitationsFunction || !record.invitationId) return notDone(refuse(503, 'PROPOSALS_UNAVAILABLE', 'reminders are not configured'));
    const out = await invoke(d, e.invitationsFunction, {
      op: 'nudge', channelArn: record.channelArn, invitationId: record.invitationId, confirmedBy: callerArn, address, note: record.draft,
    });
    if (out.ok !== true) {
      const body = (out.body ?? {}) as { code?: string; error?: string };
      return notDone(refuse(typeof out.status === 'number' ? out.status : 502, body.code || 'NUDGE_REFUSED', body.error || 'the reminder was not sent'));
    }
    return { result: http.respond(200, { applied: true, op: record.op, sent: (out.body as { sent?: boolean })?.sent === true }), done: true };
  }
  if (record.op === 'request_person' || record.op === 'request_call') {
    // THE ACT IS THE PERSON'S OWN MESSAGE (`/person`, or a call's directive), sent from their chat app on confirm, which the router
    // or the notification bridge acts on as on any
    // member's (WT28). This endpoint records the answer and invokes nothing.
    return { result: http.respond(200, { applied: true, op: record.op }), done: true };
  }
  if (record.op === 'add_to_meeting') {
    // THE PEOPLE, TO THE MEETING'S OWN CONVERSATION ALONE, by the creator of the proposal's classification, which admits
    // only a person cleared for it and never touches the room. Adding a member twice is a no-op, so asking again is safe.
    const checked = await meetingAdderRefusal(record, callerArn, d);
    if ('refused' in checked) return notDone(checked.refused);
    const invites = storedInvites(record.invites, e.appInstanceArn);
    if (!invites.length || !record.briefBy) return notDone(refuse(400, 'PROPOSAL_INVALID', 'the proposal names nobody to add'));
    const creator = e.creatorOf(profiles.resolveClassification(record.classification) ?? record.classification);
    if (!creator) return notDone(refuse(503, 'PROPOSALS_UNAVAILABLE', 'no creator is configured to add people to the meeting'));
    const out = await invoke(d, creator, {
      aeMeeting: 'add', meetingChannelArn: record.meetingChannelArn, parentChannelArn: checked.roomArn, invites, invitedBy: callerArn, briefBy: record.briefBy,
    });
    if (out.ok !== true) return notDone(refuse(502, typeof out.code === 'string' ? out.code : 'ADD_REFUSED', 'the people could not be added to the meeting'));
    return { result: http.respond(200, { applied: true, op: record.op, channelArn: record.meetingChannelArn, added: typeof out.added === 'number' ? out.added : 0 }), done: true };
  }
  if (!record.conversationType) return notDone(refuse(400, 'PROPOSAL_INVALID', 'the proposal names no conversation type'));
  // The creator of the classification the proposal resolves to, the one the caller was checked against.
  const creator = e.creatorOf(profiles.resolveClassification(record.classification) ?? record.classification);
  if (!creator) return notDone(refuse(503, 'PROPOSALS_UNAVAILABLE', 'no creator is configured to open the conversation'));
  const out = await invoke(d, creator, {
    detail: {
      conversationType: record.conversationType,
      concernedChannelArn: record.channelArn,
      forUserArn: callerArn,
      confirmedBy: callerArn,
      // THE DRAFT IS THE ROOM'S SUBJECT; without one the creator names the room from the type and its default (conversation-name.ts).
      ...(record.draft ? { topicLabel: record.draft } : {}),
    },
  });
  if (out.ok !== true || typeof out.channelArn !== 'string') return notDone(refuse(502, 'OPEN_REFUSED', 'the conversation could not be opened'));
  return { result: http.respond(200, { applied: true, op: record.op, channelArn: out.channelArn }), done: true };
}

/**
 * WHAT A DONE ACT ANSWERED, as ids and counts only: the op, the conversation it opened or added to, how many were added, and
 * whether a reminder was sent. Never a draft, a name or an address.
 */
function actResultOf(result: HttpResult): Record<string, unknown> | undefined {
  try {
    const body = JSON.parse(String((result as { body?: unknown }).body ?? '{}')) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of ['op', 'channelArn', 'added', 'sent'] as const) {
      const v = body[k];
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    return Object.keys(out).length ? out : undefined;
  } catch {
    return undefined;
  }
}

export async function applyProposal(event: any, d: ProposalsDeps = {}): Promise<HttpResult> {
  const caller = await callerPerson(event);
  if (!caller || caller.source !== 'edge') return refuse(401, 'UNAUTHENTICATED', 'a proposal is decided by the signed-in person it is addressed to');
  const e = env(d);
  if (!e.tokensTable || !e.appInstanceArn) return refuse(500, 'SERVER_MISCONFIG', 'proposals are not configured');
  const callerArn = caller.personArn ?? userArnFor(e.appInstanceArn, caller.personId);
  const body = bodyOf(event);
  if (!body) return refuse(400, 'PROPOSAL_INVALID', 'the body is not JSON');
  const handle = typeof body.proposal === 'string' && body.proposal.length <= 128 ? body.proposal : '';
  if (!handle) return refuse(400, 'PROPOSAL_INVALID', 'proposal is the handle the confirmation card carries');
  if (body.decision !== 'apply' && body.decision !== 'decline') return refuse(400, 'PROPOSAL_INVALID', 'decision is apply or decline');
  const now = Math.floor((d.now ?? Date.now)() / 1000);

  const record = await readProposal(docOf(d), e.tokensTable, handle);
  const refusal = proposalRefusal(record, callerArn, now);
  if (refusal) {
    // A REFUSED DECISION IS RECORDED TOO, and nothing is sent: the proposal's audit id and, for a fan-out's, the leaf it came from.
    if (record) {
      console.log(JSON.stringify({
        _auditEvent: 'proposal_refused', refusal, proposalId: proposalIdOf(handle), op: record.op, channelArn: record.channelArn,
        decidedBy: callerArn, ...(record.origin ? { fanOutId: record.origin.fanOutId, leafKey: record.origin.leafKey } : {}),
      }));
    }
    if (refusal === 'not-addressee' || refusal === 'assistant') {
      console.warn('[Proposals][SecurityEvent] a proposal was decided by someone it is not addressed to; refused', { refusal, op: record?.op });
    }
    const status = { unknown: 404, assistant: 403, 'not-addressee': 403, decided: 409, expired: 410 }[refusal];
    const code = { unknown: 'PROPOSAL_UNKNOWN', assistant: 'NOT_A_PERSON', 'not-addressee': 'NOT_ADDRESSEE', decided: 'PROPOSAL_DECIDED', expired: 'PROPOSAL_EXPIRED' }[refusal];
    return refuse(status, code, `the proposal cannot be decided: ${refusal}`);
  }
  const proposal = record!;
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  if (body.decision === 'apply' && proposal.op === 'send_nudge' && !ADDRESS.test(address)) {
    return refuse(400, 'ADDRESS_INVALID', 'a reminder is sent to the email address you enter');
  }

  // STILL REACHES THE CONVERSATION: a current member, as the Amazon Chime SDK answers for the caller, and cleared for
  // its classification. That classification is the proposal's, so an opening is created at a classification the
  // caller's clearance reaches; and the conversation is not archived.
  // Tags read live in this request, so `archived` below is the conversation's now.
  const access = await callerReachesConversation(event, proposal.channelArn, { appInstanceArn: e.appInstanceArn, client: messagingOf(d), liveTags: true });
  if (!access.ok) {
    const { statusCode, body } = refusalAnswer(access);
    return refuse(statusCode, body.code, body.error);
  }
  // Both sides resolved through the registry, so a tag written under an alias names the same classification.
  if (access.classification !== profiles.resolveClassification(proposal.classification)) return refuse(403, 'UNCLASSIFIED', 'the conversation is not at the proposal\'s classification');
  if (String(access.tags?.archived) === 'true') return refuse(409, 'ARCHIVED', 'the conversation is archived');
  const stillAddressed = await addresseeRefusal(proposal, callerArn, d).catch((err) => {
    console.error('[Proposals] the participant roles could not be read', { err: nameOf(err) });
    return refuse(503, 'PROPOSALS_UNAVAILABLE', 'the conversation\'s participant roles could not be read');
  });
  if (stillAddressed) return stillAddressed;

  // ONCE: the consuming update names the addressee, so only this person's decision is recorded, and only the first. An
  // apply is CLAIMED (`applying`) before its act runs, so a second apply is refused while it runs, and its outcome is
  // recorded only once the act answers.
  const decision = body.decision === 'apply' ? 'applying' : 'declined';
  const consumed = await redeemToken(docOf(d), e.tokensTable, 'proposal', handle, {
    now, channelArn: proposal.channelArn, match: { personArn: callerArn }, extra: { decision },
  });
  if (!consumed.ok) {
    const code = consumed.reason === 'consumed' ? 'PROPOSAL_DECIDED' : consumed.reason === 'expired' ? 'PROPOSAL_EXPIRED' : 'NOT_ADDRESSEE';
    return refuse(consumed.reason === 'expired' ? 410 : consumed.reason === 'consumed' ? 409 : 403, code, `the proposal cannot be decided: ${consumed.reason}`);
  }
  // THE AUDIT LINE NAMES THE PROPOSAL BY ITS AUDIT ID and, for a fan-out's, the leaf that drafted it, so one query walks a leaf to
  // its proposal, who decided it and what the act came to.
  const audit = (outcome: string, actResult?: Record<string, unknown>) => console.log(JSON.stringify({
    _auditEvent: 'proposal_decided', decision: outcome, proposalId: proposalIdOf(handle), op: proposal.op, channelArn: proposal.channelArn,
    decidedBy: callerArn, workflow: proposal.workflow, step: proposal.step,
    ...(proposal.origin ? { fanOutId: proposal.origin.fanOutId, leafKey: proposal.origin.leafKey } : {}),
    ...(actResult ? { actResult } : {}),
  }));
  if (decision === 'declined') {
    audit('declined');
    return http.respond(200, { declined: true, op: proposal.op });
  }
  // THE ACT, THEN ITS OUTCOME, TRUTHFULLY: `applied` once it was done; an act refused outright is released, so the person
  // may apply again; an act whose answer says nothing of its outcome is released only where asking again cannot do it
  // twice, and is otherwise recorded `failed`. The audit line says which.
  let act: { result: HttpResult; done: boolean } | undefined;
  try {
    act = await performAct(proposal, callerArn, address, d);
  } catch (err) {
    console.error('[Proposals] an applied proposal\'s act did not answer', { op: proposal.op, err: nameOf(err) });
  }
  const outcome = act?.done ? 'applied' : act || ACT_REPEATABLE[proposal.op] ? 'released' : 'failed';
  const actResult = act?.done ? actResultOf(act.result) : undefined;
  try {
    if (outcome === 'released') await releaseProposal(docOf(d), e.tokensTable, handle, callerArn);
    else await settleProposal(docOf(d), e.tokensTable, handle, callerArn, outcome, actResult);
  } catch (err) {
    // The claim stands: nothing is applied twice, and the audit line records what the act came to.
    console.error('[Proposals] the proposal\'s outcome could not be recorded; its claim stands', { op: proposal.op, outcome, err: nameOf(err) });
  }
  audit(outcome, actResult);
  if (act) return act.result;
  return outcome === 'released'
    ? refuse(502, 'APPLY_FAILED', 'the proposal could not be applied just now; it is still yours to apply')
    : refuse(502, 'APPLY_FAILED', 'the proposal\'s act did not answer, so it may have been done; it is not tried again');
}

export const handler = async (event: any): Promise<HttpResult> => {
  await loadProfileRegistry();
  if (event?.httpMethod === 'OPTIONS') return http.empty(204);
  const route = String(event?.resource || event?.path || event?.rawPath || '');
  const method = String(event?.httpMethod || event?.requestContext?.http?.method || '');
  if (route.endsWith(PROPOSAL_APPLY_ROUTE) && method === 'POST') return applyProposal(event);
  if (route.endsWith(STEP_UP_SPEND_ROUTE) && method === 'POST') return spendStepUp(event);
  return refuse(404, 'NOT_FOUND', 'no such route');
};
