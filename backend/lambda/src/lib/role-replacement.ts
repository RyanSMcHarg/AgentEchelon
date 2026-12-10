/**
 * THE CREATOR'S HALF OF A REPLACEMENT (ADR-069 decision 10, `AddStep.replaces`): the one person a confirmed connector fact admitted
 * alone takes the role the conversation was opened for, in place of its one holder, at the classification the creator was deployed
 * with (D12). The router asks, through the creator's role-add alias alone; the creator decides and writes. Every read and write is
 * passed in, so the rules are tested without a service.
 *
 * THE SAME RULE AS THE PERSON A CONVERSATION OPENS FOR (decision 3), and no other:
 *  - only the run's own conversation, of this app instance, standing, not archived, at this creator's classification;
 *  - only a role the conversation's type fills from the person it opens for (`{ event: 'forPerson' }`) with one holder, and never a
 *    role a connector fact fills (`{ fact: true }`), which confers no moderation and is added, never replaced;
 *  - only a person of this app instance whose clearance reaches this classification now, and, for a type whose membership comes
 *    from a source, one that source admits, as the creation requires of the person it opens for, so the next reconcile never
 *    removes them;
 *  - only a fact newer than the one the current holder holds by: a holding a fact gave records that fact's vendor event and the time
 *    the receiver published it, and a fact published no later than that replaces nobody, so a replay never swaps the holder back. A newer fact
 *    naming the holder already there is recorded as the fact the holding holds by, so an older one delayed past it is refused too.
 * In every other case nothing changes, and the refusal is counted in the log without naming anyone.
 *
 * WHAT CHANGES, in an order that never leaves two holders and fails closed part way:
 *  1. the new holder is made a member (one already a member stays one);
 *  2. the role's holding moves from the old holder to the new in one conditional write (`replaceHolding`), recording the fact;
 *  3. where the role confers moderation, the old holder loses it, unless another role they still hold confers it (as a call's end
 *     keeps a moderation another holding gave), and only then is the new holder made a moderator.
 * The old holder stays a member, holding the type's default role. A failure part way throws, and the creator answers refused.
 */
import { participantRolesOf, sourceKindOf } from '../../../lib/config/participant-roles';
import { conversationChannelArn } from './conversation-access.js';
import { isPersonOf, personIdFromArn, userArnFor } from './person-arn.js';
import { ADD_STEP_ADDED } from './event-workflow.js';
import { isRoleHeldElsewhere, moderationOrigin, parseHoldings, type ParticipantRoleHolding } from './participant-roles.js';
import type { RoleAddAnswer } from './role-additions.js';

/** The fact that decided a replacement, as the receiver's record gave it to the router. */
export interface ReplacingFact { connector: string; eventId: string; at: string }

export interface RoleReplaceRequest {
  aeRoleReplace: {
    channelArn: string;
    role: string;
    /** The one person the confirmed fact admitted alone, as an AppInstanceUser ARN. */
    person: string;
    fact: ReplacingFact;
    /** The run to hand back, as the router wrote it. */
    continueRun?: Record<string, unknown>;
  };
}

export const isRoleReplaceRequest = (e: unknown): e is RoleReplaceRequest =>
  !!e && typeof e === 'object' && !!(e as RoleReplaceRequest).aeRoleReplace && typeof (e as RoleReplaceRequest).aeRoleReplace === 'object';

export interface RoleReplacementDeps {
  appInstanceArn: string;
  classification: string;
  /** Why the creator does not act in a conversation (archived, another classification, gone), or undefined. */
  closedCode: (channelArn: string) => Promise<string | undefined>;
  /** The conversation's type, from its row; undefined where it has none. */
  typeOf: (channelArn: string) => Promise<string | undefined>;
  /** Whether a person's clearance reaches this classification now. */
  admits: (personArn: string) => Promise<boolean>;
  /** Whether the type's membership source admits the person now; true for a type with no source. */
  sourceAdmits: (typeKey: string, personArn: string) => Promise<boolean>;
  /**
   * Why the person may not lead here, as the creation asks of the person a conversation opens for (`leadRefusal`): at a shared
   * classification, one of the deployment's own people alone. Undefined where they may.
   */
  leadRefusal: (personArn: string) => Promise<string | undefined>;
  /** The row's stored holdings, as written, read consistently. */
  storedHoldings: (channelArn: string) => Promise<Record<string, Record<string, unknown>>>;
  serviceAdmin: () => Promise<string>;
  addMember: (input: { channelArn: string; inviteeArn: string; bearerArn: string }) => Promise<void>;
  /** Make a person a moderator, or stop them being one; either already so is not an error. */
  setModerator: (input: { channelArn: string; personArn: string; bearerArn: string; moderator: boolean }) => Promise<void>;
  replaceHolding: (channelArn: string, role: string, fromId: string | undefined, toId: string, holding: ParticipantRoleHolding & { fact: ReplacingFact }) => Promise<void>;
}

const ROLE = /^[a-z][a-z0-9-]{0,31}(:[a-z0-9-]{1,32})?$/;
const CONNECTOR = /^[a-z][a-z0-9-]{0,31}$/;
const EVENT_ID = /^[\x21-\x7e]{1,256}$/;
const PERSON_ID = /^[A-Za-z0-9._-]{1,128}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** The fact a stored holding records it was given by, where it records one in its shape. */
function holdingFact(raw: unknown): ReplacingFact | undefined {
  const f = raw && typeof raw === 'object' ? (raw as { fact?: unknown }).fact as Record<string, unknown> | undefined : undefined;
  if (!f || typeof f !== 'object' || typeof f.connector !== 'string' || typeof f.eventId !== 'string' || typeof f.at !== 'string') return undefined;
  return { connector: f.connector, eventId: f.eventId, at: f.at };
}

/** Replace the role's one holder with the person a confirmed fact admitted alone, in the run's own conversation and nowhere else. */
export async function replaceRoleHolder(req: RoleReplaceRequest['aeRoleReplace'], deps: RoleReplacementDeps): Promise<RoleAddAnswer> {
  const refused = (code: string): RoleAddAnswer => {
    console.warn('[role-replacement] refused; the holder is unchanged', { code, classification: deps.classification });
    return { outcome: 'refused', added: 0, notAdmitted: 0, code };
  };
  const channelArn = conversationChannelArn(req?.channelArn, deps.appInstanceArn) ?? '';
  const fact = req?.fact;
  if (!channelArn || typeof req.role !== 'string' || !ROLE.test(req.role)) return refused('INVALID_REQUEST');
  if (!fact || typeof fact !== 'object' || typeof fact.connector !== 'string' || !CONNECTOR.test(fact.connector) || typeof fact.eventId !== 'string'
    || !EVENT_ID.test(fact.eventId) || typeof fact.at !== 'string' || !ISO.test(fact.at) || !Number.isFinite(Date.parse(fact.at))) return refused('INVALID_REQUEST');
  if (typeof req.person !== 'string' || !isPersonOf(req.person, deps.appInstanceArn)) return refused('NOT_A_PERSON');
  const toId = personIdFromArn(req.person);
  if (!toId || !PERSON_ID.test(toId)) return refused('NOT_A_PERSON');
  const closed = await deps.closedCode(channelArn);
  if (closed) return refused(closed);
  const typeKey = await deps.typeOf(channelArn);
  const decl = typeKey ? participantRolesOf(typeKey)[req.role] : undefined;
  if (!typeKey || !decl) return refused('NO_SUCH_ROLE');
  // ONLY THE ROLE THE CONVERSATION WAS OPENED FOR, with one holder, and never a role a fact fills.
  const opensFor = decl.from.some((s) => 'event' in s && s.event === 'forPerson');
  if (decl.holders !== 'one' || !opensFor || decl.from.some((s) => sourceKindOf(s) === 'fact')) return refused('NOT_A_REPLACEABLE_ROLE');
  // ADMITTED AS THE PERSON A CONVERSATION OPENS FOR IS: cleared here now, and in the type's membership source where it has one.
  if (!(await deps.admits(req.person).catch(() => false))) {
    console.warn('[role-replacement] the person is not cleared for this classification; the holder is unchanged', { classification: deps.classification });
    return { outcome: 'not-cleared', added: 0, notAdmitted: 1 };
  }
  if (await deps.leadRefusal(req.person).catch(() => 'unreadable')) {
    console.warn('[role-replacement] the person may not lead a conversation at this classification; the holder is unchanged', { classification: deps.classification });
    return { outcome: 'not-cleared', added: 0, notAdmitted: 1, code: 'NOT_A_LEAD_HERE' };
  }
  if (!(await deps.sourceAdmits(typeKey, req.person).catch(() => false))) {
    console.warn('[role-replacement] the person is not in the type\'s membership source; the holder is unchanged', { classification: deps.classification });
    return { outcome: 'not-cleared', added: 0, notAdmitted: 1, code: 'NOT_IN_SOURCE' };
  }
  const stored = await deps.storedHoldings(channelArn);
  const holders = Object.keys(stored?.[req.role] ?? {}).filter((id) => PERSON_ID.test(id));
  if (holders.length > 1) return refused('MORE_THAN_ONE_HOLDER');
  const fromId = holders[0];
  const held = fromId ? holdingFact(stored[req.role][fromId]) : undefined;
  // THIS FACT ALREADY DECIDED THE HOLDING: a redelivery answers as the first did, and changes nothing.
  if (held && held.connector === fact.connector && held.eventId === fact.eventId && fromId === toId) return { outcome: ADD_STEP_ADDED, added: 0, notAdmitted: 0 };
  // A FACT NO NEWER THAN THE ONE THE HOLDER HOLDS BY replaces nobody, so a replayed or late fact never swaps the holder back.
  if (held && !(Date.parse(fact.at) > Date.parse(held.at))) return refused('STALE_FACT');
  // A NEWER FACT NAMING THE HOLDER ALREADY THERE changes no one, and becomes the fact the holding holds by, in the same conditional
  // write a swap takes: an older fact that arrives after it is refused as stale, so a delayed one never swaps the holder away.
  if (fromId === toId) {
    const kept = stored[req.role][fromId];
    try {
      await deps.replaceHolding(channelArn, req.role, fromId, toId, {
        ...(kept && typeof kept === 'object' ? kept : {}), fact: { connector: fact.connector, eventId: fact.eventId, at: fact.at },
      } as ParticipantRoleHolding & { fact: ReplacingFact });
    } catch (err) {
      if (isRoleHeldElsewhere(err)) return refused('HELD_ELSEWHERE');
      throw err;
    }
    return { outcome: ADD_STEP_ADDED, added: 0, notAdmitted: 0 };
  }

  const bearerArn = await deps.serviceAdmin();
  await deps.addMember({ channelArn, inviteeArn: req.person, bearerArn });
  const moderates = decl.confers?.moderator === true;
  try {
    await deps.replaceHolding(channelArn, req.role, fromId, toId, {
      origin: 'event', ...(moderates ? { moderation: moderationOrigin(req.role) } : {}), fact: { connector: fact.connector, eventId: fact.eventId, at: fact.at },
    });
  } catch (err) {
    if (isRoleHeldElsewhere(err)) return refused('HELD_ELSEWHERE');
    throw err;
  }
  if (moderates) {
    if (fromId) {
      // THE OLD HOLDER KEEPS MODERATION ONLY WHERE ANOTHER ROLE THEY STILL HOLD CONFERS IT, read from the holdings as they stood, this
      // role's left out.
      const others = parseHoldings(Object.fromEntries(Object.entries(stored).filter(([r]) => r !== req.role)), typeKey);
      const stays = Object.entries(others).some(([r, people]) => !!people[fromId] && participantRolesOf(typeKey)[r]?.confers?.moderator === true);
      if (!stays) await deps.setModerator({ channelArn, personArn: userArnFor(deps.appInstanceArn, fromId), bearerArn, moderator: false });
    }
    await deps.setModerator({ channelArn, personArn: req.person, bearerArn, moderator: true });
  }
  console.log(JSON.stringify({ _auditEvent: 'role_holder_replaced', role: req.role, classification: deps.classification, connector: fact.connector, replaced: !!fromId }));
  return { outcome: ADD_STEP_ADDED, added: 1, notAdmitted: 0 };
}
