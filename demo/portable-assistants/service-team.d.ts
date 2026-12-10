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
import { type ConversationTypeConfig } from '../../backend/lib/config/conversation-types.js';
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
export declare const SERVICE_TEAM: {
    readonly edition: "client";
    readonly service: "Checkout";
    readonly teamType: "checkout-team";
    readonly incidentType: "checkout-incident";
    readonly messagingType: "customer-messaging";
    readonly group: "checkout";
    readonly onCallGroup: "checkout-on-call";
    readonly onCallRole: "on-call:checkout";
    readonly accountGroup: "account-management";
    readonly accountLeadGroup: "account-team-lead";
    readonly classification: "premium";
    readonly issuers: readonly ["deployment"];
};
/**
 * THE INTEGRATED EDITION'S TEAM: signed in through Okta, whose groups (`Stratum-Checkout`, `Stratum-Checkout-OnCall`,
 * `Stratum-AccountTeam`, `Stratum-AccountTeam-Lead`) the Okta entry translates to these (`INTEGRATED_OKTA_ISSUER`). The same service
 * and roles as the client edition's; every type and group its own.
 */
export declare const INTEGRATED_SERVICE_TEAM: {
    readonly edition: "integrated";
    readonly service: "Checkout";
    readonly teamType: "integrated-checkout-team";
    readonly incidentType: "integrated-checkout-incident";
    readonly messagingType: "integrated-customer-messaging";
    readonly group: "okta-checkout";
    readonly onCallGroup: "okta-checkout-on-call";
    readonly onCallRole: "on-call:checkout";
    readonly accountGroup: "okta-account-management";
    readonly accountLeadGroup: "okta-account-team-lead";
    readonly classification: "premium";
    readonly issuers: readonly ["okta"];
};
/** Both editions' teams. */
export declare const SERVICE_TEAMS: readonly ServiceTeam[];
/** An edition's team, by its name. */
export declare function serviceTeamOf(edition: string): ServiceTeam;
/**
 * The groups an edition's conversations take their people from, each requiring the classification they are at. It grants nothing.
 * The client edition's account groups are the platform's own (`profiles.ts`), so it declares only its team's.
 */
export declare function serviceTeamMembershipGroups(team?: ServiceTeam): Record<string, string>;
/** The client edition's membership groups. */
export declare const SERVICE_TEAM_MEMBERSHIP_GROUPS: Record<string, string>;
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
export declare function serviceTeamConversationTypes(team?: ServiceTeam): Record<string, ConversationTypeConfig>;
/** The client edition's conversation types. */
export declare const SERVICE_TEAM_CONVERSATION_TYPES: Record<string, ConversationTypeConfig>;
/**
 * WHAT AN EDITION ADDS TO `deploy.config.json` FOR ITS SERVICE TEAM: its conversation types and the membership groups they take their
 * people from. A deployment running both editions composes both fragments; they share no key.
 *
 * Each type admits the edition's issuer alone, by its id in the deployment's issuer registry. An operator whose issuer has another
 * id names it (`npm run demo:team-room -- config --issuers=<id>`).
 */
export declare function serviceTeamDeployFragment(admitsIssuers?: readonly string[], team?: ServiceTeam): {
    conversationTypes: Record<string, ConversationTypeConfig>;
    membershipGroups: Record<string, string>;
};
/**
 * EVERY WORKFLOW ON ONE EDITION'S SERVICE TEAM CONVERSATIONS: each `types` entry and each opened `type` that is the platform's
 * `ops` or `ops-team`, or the other edition's type of the same part, becomes this edition's, the platform's on-call becomes the team's
 * on-call (as a role and as a mention), and the platform's secondary on-call is taken out of every list that names it. A workflow that
 * still names any of those types or roles afterwards is refused, naming it, so a change to the shipped workflows is revisited rather than run where the team's
 * conversations are not. A workflow already on the team's types passes through unchanged.
 */
export declare function forTheServiceTeam(wfs: Record<string, EventWorkflow>, team?: ServiceTeam): Record<string, EventWorkflow>;
/**
 * Both editions' conversation types, as a deployment running both declares them side by side: what a check of a version that names
 * either edition's types (the Advisor's welcomes name both) reads them against.
 */
export declare const EVERY_EDITION_CONVERSATION_TYPES: Record<string, ConversationTypeConfig>;
