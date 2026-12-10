/**
 * THE SERVICE TEAM THAT OWNS THE INCIDENT, ONE PER EDITION OF THE INCIDENT DEMO (integrated/PLAN.md section 5.2).
 *
 * The team that owns the failing service owns its incident: it triages it in its own standing conversation and works it in its own
 * incident conversation, each a conversation type this demo declares (`conversationTypes` in deploy.config.json), led by its own
 * on-call and filled from its own group, and the account team tells customers beside it in a customer messaging conversation.
 *
 * EACH EDITION SIGNS ITS CAST IN ONE WAY, as a company does: the client edition (people work in AgentEchelon's own chat client)
 * through the deployment's own pool, the quickest to set up; the integrated edition (PagerDuty, Slack and Zoom in front of it)
 * through Okta, as most companies run. So each edition has its own types, its own groups and its own issuer, and they share no name:
 * a group is read from every issuer that holds groups, and two editions on one group would give a one-holder role two holders. Both
 * editions are deployed side by side, and a deployment switches between them by an Ops version alone, never a deploy.
 *
 * The platform's own `ops` and `ops-team` types and their `ops` groups stay as the platform ships them. This demo declares its own
 * types beside them and runs none of its workflows there: the Ops version's workflows are the platform's shipped ones, each moved
 * onto the edition's types and on-call (`forTheServiceTeam`).
 */
import { CONVERSATION_TYPES, DEFAULT_MESSAGE_FLOW, MAX_CONVERSATION_TTL_DAYS, type ConversationTypeConfig } from '../../backend/lib/config/conversation-types.js';
import type { EventWorkflow } from '../../backend/lambda/src/lib/event-workflow.js';

/**
 * ONE EDITION'S TEAM THAT OWNS THE FAILING SERVICE, and every name the edition gives it: the service, its conversation types, the
 * membership groups they take their people from, the participant role its on-call holds, and the issuer its people sign in through.
 * The workflows, the setup scripts and the watches read these, so the team is named in one place.
 */
export interface ServiceTeam {
  /** Which edition this is. */
  readonly edition: 'client' | 'integrated';
  /** The service the team owns. In the integrated edition, the PagerDuty service whose EventBridge integration feeds the connector. */
  readonly service: string;
  /** The team's standing conversation, where an incident is triaged and opened. */
  readonly teamType: string;
  /** An incident's own conversation, opened from the team's for each incident. */
  readonly incidentType: string;
  /** The account team's customer messaging beside an incident. */
  readonly messagingType: string;
  /** The team: every member of both conversations. */
  readonly group: string;
  /** Who is on call for the service now, a group, so a rotation is a group change. */
  readonly onCallGroup: string;
  /** The participant role the on-call holds in both conversations. */
  readonly onCallRole: string;
  /** The account team: every member of the customer messaging. */
  readonly accountGroup: string;
  /** The account team's lead, who approves each customer notice. */
  readonly accountLeadGroup: string;
  /** The classification every one of its conversations is at, the one the ops assistant serves. */
  readonly classification: string;
  /** The issuers its people sign in through, by their ids in the deployment's issuer registry: one, as a company has. */
  readonly issuers: readonly string[];
}

/** THE CLIENT EDITION'S TEAM: signed in through the deployment's own pool, on the plain names a deployment without an identity provider runs. */
export const SERVICE_TEAM = {
  edition: 'client',
  service: 'Checkout',
  teamType: 'checkout-team',
  incidentType: 'checkout-incident',
  // The platform's own customer messaging type, whose groups are the account team's in the pool.
  messagingType: 'customer-messaging',
  group: 'checkout',
  onCallGroup: 'checkout-on-call',
  onCallRole: 'on-call:checkout',
  accountGroup: 'account-management',
  accountLeadGroup: 'account-team-lead',
  classification: 'premium',
  issuers: ['deployment'],
} as const satisfies ServiceTeam;

/**
 * THE INTEGRATED EDITION'S TEAM: signed in through Okta, whose groups (`Stratum-Checkout`, `Stratum-Checkout-OnCall`,
 * `Stratum-AccountTeam`, `Stratum-AccountTeam-Lead`) the Okta entry translates to these (`INTEGRATED_OKTA_ISSUER`). The same service
 * and roles as the client edition's; every type and group its own.
 */
export const INTEGRATED_SERVICE_TEAM = {
  edition: 'integrated',
  service: 'Checkout',
  teamType: 'integrated-checkout-team',
  incidentType: 'integrated-checkout-incident',
  messagingType: 'integrated-customer-messaging',
  group: 'okta-checkout',
  onCallGroup: 'okta-checkout-on-call',
  onCallRole: 'on-call:checkout',
  accountGroup: 'okta-account-management',
  accountLeadGroup: 'okta-account-team-lead',
  classification: 'premium',
  issuers: ['okta'],
} as const satisfies ServiceTeam;

/** Both editions' teams. */
export const SERVICE_TEAMS: readonly ServiceTeam[] = [SERVICE_TEAM, INTEGRATED_SERVICE_TEAM];

/** An edition's team, by its name. */
export function serviceTeamOf(edition: string): ServiceTeam {
  const team = SERVICE_TEAMS.find((t) => t.edition === edition);
  if (!team) throw new Error(`the incident demo has a client and an integrated edition; "${edition}" is neither`);
  return team;
}

/**
 * The groups an edition's conversations take their people from, each requiring the classification they are at. It grants nothing.
 * The client edition's account groups are the platform's own (`profiles.ts`), so it declares only its team's.
 */
export function serviceTeamMembershipGroups(team: ServiceTeam = SERVICE_TEAM): Record<string, string> {
  const groups: Record<string, string> = { [team.group]: team.classification, [team.onCallGroup]: team.classification };
  if (team.messagingType !== SERVICE_TEAM.messagingType) {
    groups[team.accountGroup] = team.classification;
    groups[team.accountLeadGroup] = team.classification;
  }
  return groups;
}

/** The client edition's membership groups. */
export const SERVICE_TEAM_MEMBERSHIP_GROUPS: Record<string, string> = serviceTeamMembershipGroups(SERVICE_TEAM);

/**
 * AN EDITION'S SERVICE TEAM CONVERSATION TYPES (`conversationTypes` in deploy.config.json, DESIGN-CONVERSATION-TYPES section 8):
 *  - the team's standing conversation (`initiation: 'system'`), the team's group as its people, its on-call leading it, where the
 *    incident's trigger is attached (an alarm in the client edition, the PagerDuty page in the integrated one) and the incident is
 *    triaged;
 *  - an incident's conversation, opened by the triage for the on-call (or, in the integrated edition, the person PagerDuty paged), a
 *    thread of the team's, with the ops assistant beside the classification's primary and the ops assistant's version owning its
 *    workflows. No event opens it: the team's triage does (`openedByWorkflow`);
 *  - for the integrated edition, its customer messaging: the platform's declaration with the edition's account groups. The client
 *    edition runs on the platform's own.
 * Every type admits the edition's issuer alone (`admitsIssuers`, T1 and FR23): its people are refused in the other edition's
 * conversations even where the classification clears them. The incident type also declares what the integrated edition reaches it
 * through: the PagerDuty incident's key its opening records (`watches: 'pagerduty'`) and a Zoom call's relayed lines, each inert
 * where no such connector is declared.
 */
export function serviceTeamConversationTypes(team: ServiceTeam = SERVICE_TEAM): Record<string, ConversationTypeConfig> {
  const onCall = { from: [{ group: team.onCallGroup }], holders: 'one' as const, confers: { moderator: true } };
  const types: Record<string, ConversationTypeConfig> = {
    [team.teamType]: {
      relays: ['email'],
      name: `${team.service} Team`,
      classifications: [team.classification],
      membershipSource: { group: team.group },
      admitsIssuers: [...team.issuers],
      driftEnabled: true,
      messageFlow: DEFAULT_MESSAGE_FLOW,
      defaultAgents: ['advisor'],
      optionalAgents: ['ops-premium'],
      workflowOwner: { assistantRole: 'ops' },
      initiation: 'system',
      participants: {
        participantRoles: { [team.onCallRole]: onCall },
        meetingHost: [team.onCallRole],
      },
      expiration: { days: MAX_CONVERSATION_TTL_DAYS, criterion: 'LAST_MESSAGE_TIMESTAMP' },
    },
    [team.incidentType]: {
      // A ZOOM CALL'S LINES are relayed into the incident conversation where a zoom connector is declared (integrated edition, Phase 5).
      relays: ['email', 'zoom'],
      classifications: [team.classification],
      membershipSource: { group: team.group },
      admitsIssuers: [...team.issuers],
      driftEnabled: false,
      relation: 'thread',
      messageFlow: DEFAULT_MESSAGE_FLOW,
      defaultAgents: ['advisor', 'ops-premium'],
      workflowOwner: { assistantRole: 'ops' },
      initiation: 'alert',
      // OPENED BY THE TEAM'S TRIAGE ALONE. Where a PagerDuty fact started the triage, its open step records the incident's key, so the
      // incident's later facts reach it; an alarm records none.
      openedByWorkflow: { from: [team.teamType], watches: 'pagerduty' },
      expiration: { days: 30, criterion: 'LAST_MESSAGE_TIMESTAMP' },
      participants: {
        participantRoles: {
          lead: { from: [{ event: 'forPerson' }], holders: 'one', confers: { moderator: true } },
          [team.onCallRole]: onCall,
          // A person a connector fact's record admitted as an assignee is added as a responder by a workflow's add step (ADR-069
          // decision 9); every other member responds.
          responder: { from: [{ fact: true }] },
        },
        defaultRole: 'responder',
        meetingHost: ['lead', team.onCallRole],
        meetingSpeakers: ['lead', team.onCallRole, 'responder'],
      },
    },
  };
  if (team.messagingType !== SERVICE_TEAM.messagingType) types[team.messagingType] = messagingTypeFor(team);
  return types;
}

/**
 * THE PLATFORM'S CUSTOMER MESSAGING, WITH AN EDITION'S ACCOUNT TEAM: its people from the edition's account group, its lead from the
 * edition's account lead group, admitting the edition's issuer alone. Read from the platform's declaration, so the two cannot drift.
 */
function messagingTypeFor(team: ServiceTeam): ConversationTypeConfig {
  const platform = CONVERSATION_TYPES[SERVICE_TEAM.messagingType as keyof typeof CONVERSATION_TYPES];
  const lead = platform?.participants?.participantRoles?.['lead:accounts'];
  if (platform?.membershipSource?.group !== SERVICE_TEAM.accountGroup || !lead?.from?.some((s) => 'group' in s && s.group === SERVICE_TEAM.accountLeadGroup)) {
    throw new Error(`the platform's ${SERVICE_TEAM.messagingType} no longer takes its people from ${SERVICE_TEAM.accountGroup} and its lead from ${SERVICE_TEAM.accountLeadGroup}; the ${team.edition} edition's must be revisited`);
  }
  const type = JSON.parse(JSON.stringify(platform)) as ConversationTypeConfig;
  type.membershipSource = { group: team.accountGroup };
  type.admitsIssuers = [...team.issuers];
  type.participants!.participantRoles!['lead:accounts'] = { ...lead, from: [{ group: team.accountLeadGroup }] };
  return type;
}

/** The client edition's conversation types. */
export const SERVICE_TEAM_CONVERSATION_TYPES: Record<string, ConversationTypeConfig> = serviceTeamConversationTypes(SERVICE_TEAM);

/**
 * WHAT AN EDITION ADDS TO `deploy.config.json` FOR ITS SERVICE TEAM: its conversation types and the membership groups they take their
 * people from. A deployment running both editions composes both fragments; they share no key.
 *
 * Each type admits the edition's issuer alone, by its id in the deployment's issuer registry. An operator whose issuer has another
 * id names it (`npm run demo:team-room -- config --issuers=<id>`).
 */
export function serviceTeamDeployFragment(admitsIssuers?: readonly string[], team: ServiceTeam = SERVICE_TEAM): {
  conversationTypes: Record<string, ConversationTypeConfig>; membershipGroups: Record<string, string>;
} {
  const types = serviceTeamConversationTypes(team);
  if (admitsIssuers) {
    const issuers = [...new Set(admitsIssuers.map((id) => id.trim()).filter(Boolean))];
    if (!issuers.length) throw new Error('the service team admits at least one issuer');
    for (const type of Object.values(types)) type.admitsIssuers = [...issuers];
  }
  return { conversationTypes: types, membershipGroups: serviceTeamMembershipGroups(team) };
}

/**
 * The types a workflow handed to `forTheServiceTeam` may name that are not the given team's, and what each becomes for it: the
 * platform's `ops` and `ops-team`, and the other edition's three types, so the integrated delta, built on the client edition's
 * workflows, lands on its own types.
 */
function foreignTypes(team: ServiceTeam): Record<string, string> {
  const map: Record<string, string> = { ops: team.incidentType, 'ops-team': team.teamType };
  for (const other of SERVICE_TEAMS) {
    if (other === team) continue;
    map[other.teamType] = team.teamType;
    map[other.incidentType] = team.incidentType;
    map[other.messagingType] = team.messagingType;
  }
  for (const [from, to] of Object.entries(map)) if (from === to) delete map[from];
  return map;
}

/** The platform's on-call role on those types. */
const PLATFORM_ON_CALL = 'on-call:ops';
/** The platform's secondary on-call, a role the service team's conversations do not hold. */
const PLATFORM_SECONDARY = 'secondary:ops';

/**
 * EVERY WORKFLOW ON ONE EDITION'S SERVICE TEAM CONVERSATIONS: each `types` entry and each opened `type` that is the platform's
 * `ops` or `ops-team`, or the other edition's type of the same part, becomes this edition's, the platform's on-call becomes the team's
 * on-call (as a role and as a mention), and the platform's secondary on-call is taken out of every list that names it. A workflow that
 * still names any of those types or roles afterwards is refused, naming it, so a change to the shipped workflows is revisited rather than run where the team's
 * conversations are not. A workflow already on the team's types passes through unchanged.
 */
export function forTheServiceTeam(wfs: Record<string, EventWorkflow>, team: ServiceTeam = SERVICE_TEAM): Record<string, EventWorkflow> {
  const PLATFORM_TYPES = foreignTypes(team);
  const walk = (v: unknown, key?: string): unknown => {
    if (Array.isArray(v)) {
      const kept = v.filter((x) => x !== PLATFORM_SECONDARY).map((x) => walk(x));
      return key === 'types' ? kept.map((t) => (typeof t === 'string' && PLATFORM_TYPES[t]) || t) : kept;
    }
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'type' && typeof x === 'string' && PLATFORM_TYPES[x] ? PLATFORM_TYPES[x] : walk(x, k)]));
    }
    if (v === PLATFORM_ON_CALL) return team.onCallRole;
    if (v === `participantRole:${PLATFORM_ON_CALL}`) return `participantRole:${team.onCallRole}`;
    return v;
  };
  const out = walk(wfs) as Record<string, EventWorkflow>;
  for (const [key, wf] of Object.entries(out)) {
    const named: string[] = [];
    const look = (v: unknown, k?: string): void => {
      if (Array.isArray(v)) {
        for (const x of v) { if (k === 'types' && typeof x === 'string' && x in PLATFORM_TYPES) named.push(x); look(x); }
        return;
      }
      if (v && typeof v === 'object') {
        for (const [kk, x] of Object.entries(v)) { if (kk === 'type' && typeof x === 'string' && x in PLATFORM_TYPES) named.push(x); look(x, kk); }
        return;
      }
      if (typeof v === 'string' && /(^|:)(on-call|secondary):ops$/.test(v)) named.push(v);
    };
    look(wf);
    if (named.length) throw new Error(`the ${team.edition} edition's ${key} still names ${[...new Set(named)].join(', ')}, not its own; the workflow must be revisited`);
  }
  return out;
}

/**
 * Both editions' conversation types, as a deployment running both declares them side by side: what a check of a version that names
 * either edition's types (the Advisor's welcomes name both) reads them against.
 */
export const EVERY_EDITION_CONVERSATION_TYPES: Record<string, ConversationTypeConfig> = Object.assign({}, ...SERVICE_TEAMS.map((t) => serviceTeamConversationTypes(t)));
