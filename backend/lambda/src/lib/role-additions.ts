/**
 * THE CREATOR'S HALF OF A WORKFLOW'S ADD STEP (WT127, `AddStep`): add the holders of one participant role to the conversation
 * the run is in, at the classification the creator was deployed with (D12). The router asks; the creator, which holds the
 * membership grant, decides and adds. Every read and write is passed in, so the rules are tested without a service.
 *
 * ONLY THE RUN'S OWN CONVERSATION: an ARN of this app instance, standing, not archived, at this creator's classification. A
 * conversation at another classification is refused before anything is read, so no step adds anyone across a classification.
 *
 * ONLY A ROLE ITS TYPE DECLARES, from its own source:
 *  - a group source (`{ group }`): the group's people the classification admits (`resolveAllowedSet`); the request names nobody;
 *  - a fact source (`{ fact: true }`): the person, or the several people, the router confirmed from a connector fact's record; them alone.
 * Any other source is filled at creation and never added here.
 *
 * EACH HOLDER IS ADMITTED AGAINST THE CLASSIFICATION, as any membership is: a person whose clearance does not reach it is not
 * added, holds nothing, and is counted, never named, in the log. Each added holder's holding is recorded on the row. No add
 * makes anyone a moderator.
 *
 * FOR THE CALL ALONE (`during: 'meeting'`, `call-holdings.ts`): only while the conversation's meeting runs, by its rows; each
 * holding records that meeting, its own conversation and `until`, and a person already a member is not added and given none.
 */
import { participantRolesOf, sourceKindOf } from '../../../lib/config/participant-roles';
import { conversationChannelArn } from './conversation-access.js';
import { isPersonOf, personIdFromArn } from './person-arn.js';
import { ADD_STEP_ADDED, factPeopleOf } from './event-workflow.js';
import { callHoldingOf, type CallHolding } from './participant-roles.js';
import { callHoldingUntil, type RunningCall } from './call-holdings.js';

export interface RoleAddRequest {
  aeRoleAdd: {
    channelArn: string;
    role: string;
    /** For a fact-sourced role only: the person the router confirmed, as their AppInstanceUser ARN. */
    person?: string;
    /**
     * For a fact-sourced role only: every person a fact's record admitted, where it admitted several (ADR-069 decision 9), as
     * AppInstanceUser ARNs; at most `MAX_FACT_PEOPLE`, never beside `person`. Each is admitted as any holder is.
     */
    people?: string[];
    /** The run to hand back, as the router wrote it. */
    continueRun?: Record<string, unknown>;
    /** The platform exit (WT28): the assistant that tells the room when nobody could be added. */
    tellRoomBy?: string;
    /** For the conversation's running call alone: each holding is time-bound and revoked when the call ends. */
    during?: 'meeting';
  };
}

export type RoleAddOutcome = typeof ADD_STEP_ADDED | 'no-holder' | 'not-cleared' | 'refused';
export interface RoleAddAnswer { outcome: RoleAddOutcome; added: number; notAdmitted: number; code?: string }

export interface RoleAdditionDeps {
  appInstanceArn: string;
  classification: string;
  /** Why the creator does not act in a conversation (archived, another classification, gone), or undefined. */
  closedCode: (channelArn: string) => Promise<string | undefined>;
  /** The conversation's type, from its row; undefined where it has none. */
  typeOf: (channelArn: string) => Promise<string | undefined>;
  /** A group's people this classification admits, for this type. */
  groupAdmitted: (group: string, typeKey: string) => Promise<string[]>;
  /** Whether a person's clearance reaches this classification now. */
  admits: (personArn: string) => Promise<boolean>;
  serviceAdmin: () => Promise<string>;
  addMember: (input: { channelArn: string; inviteeArn: string; bearerArn: string }) => Promise<void>;
  recordHolding: (channelArn: string, role: string, personId: string, origin: 'group' | 'fact', call?: CallHolding) => Promise<void>;
  /** For a call's add: the meeting the conversation's call runs in now, by its rows, or undefined. */
  runningCallOf?: (channelArn: string) => Promise<RunningCall | undefined>;
  /** For a call's add: whether a person is a member now, read as the service admin. */
  isMember?: (channelArn: string, personArn: string, bearerArn: string) => Promise<boolean>;
  /** For a call's add: one person's stored holding of the role, as written. */
  storedHolding?: (channelArn: string, role: string, personId: string) => Promise<unknown>;
  /** The deployment's meeting limit in minutes. */
  maxMinutes?: number;
  now?: () => number;
}

export const isRoleAddRequest = (e: unknown): e is RoleAddRequest =>
  !!e && typeof e === 'object' && !!(e as RoleAddRequest).aeRoleAdd && typeof (e as RoleAddRequest).aeRoleAdd === 'object';

const ROLE = /^[a-z][a-z0-9-]{0,31}(:[a-z0-9-]{1,32})?$/;

/** Add one role's holders to the run's own conversation, and nowhere else. */
export async function addRoleHolders(req: RoleAddRequest['aeRoleAdd'], deps: RoleAdditionDeps): Promise<RoleAddAnswer> {
  const refused = (code: string): RoleAddAnswer => ({ outcome: 'refused', added: 0, notAdmitted: 0, code });
  const channelArn = conversationChannelArn(req.channelArn, deps.appInstanceArn) ?? '';
  if (!channelArn || typeof req.role !== 'string' || !ROLE.test(req.role)) return refused('INVALID_REQUEST');
  const closed = await deps.closedCode(channelArn);
  if (closed) return refused(closed);
  const typeKey = await deps.typeOf(channelArn);
  const decl = typeKey ? participantRolesOf(typeKey)[req.role] : undefined;
  if (!typeKey || !decl) return refused('NO_SUCH_ROLE');
  // A CALL'S ADD NEEDS THE CALL: the meeting its conversation runs now, read from the rows, never from the request.
  let call: { meeting: string; meetingConversation: string; until: string } | undefined;
  if (req.during !== undefined) {
    if (req.during !== 'meeting' || !deps.runningCallOf || !deps.isMember || !deps.storedHolding || !deps.maxMinutes) return refused('INVALID_REQUEST');
    const running = await deps.runningCallOf(channelArn);
    const until = running ? callHoldingUntil(running.startedAt, deps.maxMinutes, (deps.now ?? Date.now)()) : undefined;
    if (!running || !until) return refused('NO_MEETING');
    call = { meeting: running.meetingId, meetingConversation: running.meetingConversationArn, until };
  }

  const kinds = decl.from.map((s) => sourceKindOf(s));
  const group = decl.from.find((s) => sourceKindOf(s) === 'group') as { group: string } | undefined;
  let candidates: string[];
  let origin: 'group' | 'fact';
  if (req.person !== undefined && req.people !== undefined) return refused('INVALID_REQUEST');
  if (req.person !== undefined) {
    // A NAMED PERSON ONLY FOR A ROLE A CONNECTOR FACT FILLS, and only a person of this app instance.
    if (!kinds.includes('fact') || !isPersonOf(req.person, deps.appInstanceArn)) return refused('NOT_A_FACT_ROLE');
    candidates = [req.person];
    origin = 'fact';
  } else if (req.people !== undefined) {
    // SEVERAL NAMED PEOPLE, likewise only for a role a connector fact fills: every one a person of this app instance, at most
    // `MAX_FACT_PEOPLE`, or nobody is added.
    const people = factPeopleOf(req.people, deps.appInstanceArn);
    if (!kinds.includes('fact') || !Array.isArray(req.people) || !people || !people.length) return refused('NOT_A_FACT_ROLE');
    candidates = people;
    origin = 'fact';
  } else if (group) {
    candidates = await deps.groupAdmitted(group.group, typeKey);
    origin = 'group';
  } else {
    return refused('NOT_ADDED_ON_REQUEST');
  }
  if (!candidates.length) return { outcome: 'no-holder', added: 0, notAdmitted: 0 };

  const admitted: string[] = [];
  for (const person of candidates) if (await deps.admits(person).catch(() => false)) admitted.push(person);
  const notAdmitted = candidates.length - admitted.length;
  if (!admitted.length) {
    console.warn('[role-additions] nobody the role names is cleared for this classification; nobody was added', { role: req.role, notAdmitted });
    return { outcome: 'not-cleared', added: 0, notAdmitted };
  }
  const bearerArn = await deps.serviceAdmin();
  let added = 0;
  for (const person of admitted) {
    const personId = personIdFromArn(person) as string;
    if (call) {
      // THE SAME CALL'S ADD AGAIN KEEPS ITS FIRST `until`. AN EARLIER CALL'S HOLDING IS REPLACED by this call's, with this
      // call's own `until`, never extended. A PERSON HERE WITH NO CALL HOLDING was here before the call and is left as they are.
      const earlier = callHoldingOf(((await deps.storedHolding!(channelArn, req.role, personId)) as { call?: unknown } | undefined)?.call);
      if (earlier?.meeting !== call.meeting) {
        if (!earlier && await deps.isMember!(channelArn, person, bearerArn)) continue;
        // THE HOLDING IS RECORDED BEFORE THE MEMBERSHIP, so no person is ever a member for a call with no holding naming its end.
        await deps.recordHolding(channelArn, req.role, personId, origin, call);
      }
      await deps.addMember({ channelArn, inviteeArn: person, bearerArn });
    } else {
      await deps.addMember({ channelArn, inviteeArn: person, bearerArn });
      await deps.recordHolding(channelArn, req.role, personId, origin);
    }
    added++;
  }
  if (call && !added) return { outcome: 'no-holder', added: 0, notAdmitted };
  console.log(JSON.stringify({ _auditEvent: 'role_holders_added', role: req.role, classification: deps.classification, added, notAdmitted, ...(call ? { forCall: true } : {}) }));
  return { outcome: ADD_STEP_ADDED, added, notAdmitted };
}
