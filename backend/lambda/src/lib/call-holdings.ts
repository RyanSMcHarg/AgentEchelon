/**
 * A PERSON BROUGHT INTO A CONVERSATION FOR ONE CALL HOLDS IT FOR THAT CALL ALONE (a workflow's add step with
 * `during: 'meeting'`, WT127). A workflow that calls in an on-duty specialist brings them in this way: they
 * are in the call, so they are in the conversation, and only while the call runs.
 *
 * THE HOLDING IS TIME-BOUND ON THE CONVERSATION'S ROW (`participantRoles.<role>.<person>.call`): the meeting it was given for,
 * the meeting's own conversation (C.7), and `until`, the meeting's start plus the deployment's meeting limit plus
 * {@link CALL_HOLDING_GRACE_MINUTES}. Every reader reads it as held only before `until` (`parseHoldings`).
 *
 * IT IS REVOKED THREE WAYS, each the same act (`revokeCallHoldings`), served by the classification's creator to its own router
 * alone (the `role-add` alias):
 *  - the meeting's end: the router's `meeting-ended` handling asks for it, naming the meeting;
 *  - a backstop: a one-shot schedule at `until` (`CallHoldingFiring`), created by the router BEFORE the add is asked, so no
 *    holding is ever given without its end already scheduled; a missed end still removes the person;
 *  - any revocation also takes every holding of the row whose `until` has passed.
 * Revoking removes the moderation the holding conferred, then the person's membership of the meeting's conversation and of
 * the conversation, and only then the holding itself, so a revocation that fails part way is retried with the holding still
 * there to name what to remove. A person who holds any other role in the conversation keeps their membership, and one whose other
 * holding made them a moderator keeps their moderation.
 *
 * A RE-ADD IS A FRESH HOLDING. A later call's add records that call's meeting and its own `until`; it never extends an earlier
 * holding, and an earlier call's backstop finds a holding for another meeting and leaves it. The same call's add asked again
 * keeps the `until` it was first given.
 *
 * A PERSON ALREADY IN THE CONVERSATION IS NOT GIVEN A CALL HOLDING, so the end of a call never removes someone who was there
 * before it.
 */
import { callHoldingOf, type CallHolding } from './participant-roles.js';
import { conversationChannelArn } from './conversation-access.js';
import { isPersonOf, userArnFor } from './person-arn.js';
import { isMeetingId } from './meeting-lifecycle.js';

/** How long after the deployment's meeting limit a call holding still stands: the limit's watch ends the meeting first. */
export const CALL_HOLDING_GRACE_MINUTES = 10;

/** The instant a holding for a call that started at `startedAt` ends whatever happens, or undefined where it is already past. */
export function callHoldingUntil(startedAt: string, maxMinutes: number, now = Date.now()): string | undefined {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return undefined;
  const until = started + (maxMinutes + CALL_HOLDING_GRACE_MINUTES) * 60_000;
  return until > now ? new Date(until).toISOString() : undefined;
}

/** The meeting a conversation's call runs in now, as the rows record it: the meeting's own conversation and its start. */
export interface RunningCall { meetingId: string; meetingConversationArn: string; startedAt: string }

/** A call holding's backstop firing: ids only, named by the conversation and the meeting. */
export interface CallHoldingFiring { kind: 'call-holding'; channelArn: string; meetingId: string }

/** A backstop firing, or null when the input is not one. */
export function callHoldingFiringOf(raw: unknown): CallHoldingFiring | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || r.kind !== 'call-holding') return null;
  if (typeof r.channelArn !== 'string' || !r.channelArn.includes('/channel/')) return null;
  if (!isMeetingId(r.meetingId)) return null;
  return { kind: 'call-holding', channelArn: r.channelArn, meetingId: r.meetingId };
}

/** What the router asks the creator, through the `role-add` alias alone: revoke a call's holdings in one conversation. */
export interface CallRevokeRequest { aeRoleRevoke: { channelArn: string; meetingId: string; why: 'ended' | 'deadline' } }

export const isCallRevokeRequest = (e: unknown): e is CallRevokeRequest =>
  !!e && typeof e === 'object' && !!(e as CallRevokeRequest).aeRoleRevoke && typeof (e as CallRevokeRequest).aeRoleRevoke === 'object';

export interface CallRevokeAnswer { revoked: number; kept: number; code?: string }

export interface CallRevokeDeps {
  appInstanceArn: string;
  /** Whether the conversation is another classification's, or not one at all. An archived one of this classification is still revoked. */
  notThisClassification: (channelArn: string) => Promise<boolean>;
  /** The row's stored holdings, as written (expired ones included), read consistently. */
  storedHoldings: (channelArn: string) => Promise<Record<string, Record<string, unknown>>>;
  serviceAdmin: () => Promise<string>;
  /** Remove a moderator; one who is not a moderator is not an error. */
  removeModerator: (input: { channelArn: string; personArn: string; bearerArn: string }) => Promise<void>;
  /** Remove a member; one who is not a member is not an error. */
  removeMember: (input: { channelArn: string; personArn: string; bearerArn: string }) => Promise<void>;
  /** Drop the holding while it is still for this meeting; false where it is not. */
  dropHolding: (channelArn: string, role: string, personId: string, meetingId: string) => Promise<boolean>;
  now?: () => number;
}

/** Whether a holding ends now: it is for the meeting named, or its `until` has passed. */
const endsNow = (call: CallHolding, meetingId: string, now: number): boolean => call.meeting === meetingId || !(Date.parse(call.until) > now);

/**
 * REVOKE A CALL'S HOLDINGS in one conversation of this classification: every holding for the meeting named, and every call
 * holding whose `until` has passed. See the file comment for the order and what a person keeps.
 */
export async function revokeCallHoldings(req: CallRevokeRequest['aeRoleRevoke'], deps: CallRevokeDeps): Promise<CallRevokeAnswer> {
  const channelArn = conversationChannelArn(req.channelArn, deps.appInstanceArn) ?? '';
  if (!channelArn || !isMeetingId(req.meetingId)) return { revoked: 0, kept: 0, code: 'INVALID_REQUEST' };
  if (await deps.notThisClassification(channelArn)) return { revoked: 0, kept: 0, code: 'NOT_THIS_CLASSIFICATION' };
  const now = (deps.now ?? Date.now)();
  const stored = await deps.storedHoldings(channelArn);
  const ending: Array<{ role: string; personId: string; call: CallHolding; moderation?: string }> = [];
  // WHO STAYS A MEMBER: anyone holding a role this revocation does not end. WHO STAYS A MODERATOR: anyone such a holding made one.
  const staying = new Set<string>();
  const moderating = new Set<string>();
  for (const [role, people] of Object.entries(stored)) {
    for (const [personId, raw] of Object.entries(people ?? {})) {
      const h = (raw && typeof raw === 'object' ? raw : {}) as { call?: unknown; moderation?: unknown };
      const call = callHoldingOf(h.call);
      if (call && endsNow(call, req.meetingId, now)) ending.push({ role, personId, call, ...(typeof h.moderation === 'string' ? { moderation: h.moderation } : {}) });
      else {
        staying.add(personId);
        if (typeof h.moderation === 'string') moderating.add(personId);
      }
    }
  }
  if (!ending.length) return { revoked: 0, kept: 0 };
  const bearerArn = await deps.serviceAdmin();
  let revoked = 0;
  let kept = 0;
  for (const e of ending) {
    const personArn = userArnFor(deps.appInstanceArn, e.personId);
    if (!isPersonOf(personArn, deps.appInstanceArn)) continue;
    if (e.moderation && !moderating.has(e.personId)) await deps.removeModerator({ channelArn, personArn, bearerArn });
    if (staying.has(e.personId)) {
      kept++;
    } else {
      // THE MEETING'S OWN CONVERSATION FIRST, then this one, so the person cannot be admitted into the meeting again from here.
      const meetingArn = e.call.meetingConversation ? conversationChannelArn(e.call.meetingConversation, deps.appInstanceArn) : undefined;
      if (meetingArn && meetingArn !== channelArn) await deps.removeMember({ channelArn: meetingArn, personArn, bearerArn });
      await deps.removeMember({ channelArn, personArn, bearerArn });
    }
    if (await deps.dropHolding(channelArn, e.role, e.personId, e.call.meeting)) revoked++;
  }
  console.log(JSON.stringify({ _auditEvent: 'call_holdings_revoked', why: req.why, revoked, kept }));
  return { revoked, kept };
}

/** Whether a row's stored holdings hold any call holding a revocation for this meeting would end. */
export function hasCallHoldingFor(stored: unknown, meetingId: string, now = Date.now()): boolean {
  if (!stored || typeof stored !== 'object') return false;
  return Object.values(stored as Record<string, unknown>).some((people) => !!people && typeof people === 'object'
    && Object.values(people as Record<string, unknown>).some((h) => {
      const call = callHoldingOf((h as { call?: unknown } | null)?.call);
      return !!call && endsNow(call, meetingId, now);
    }));
}
