import type { ConversationTypeConfig } from '../../../backend/lib/config/conversation-types.js';
export { INTEGRATED_SERVICE_TEAM } from '../service-team.js';
/**
 * The Okta org (an example: the issuer, discovery URL and audience are the deployer's), with this edition's groups alone: the service
 * team, its on-call, the account team and its lead, each into `premium` and this edition's membership groups. Okta's own group names
 * are unchanged; only what they translate to is this edition's.
 */
export declare const INTEGRATED_OKTA_ISSUER: {
    id: string;
    kind: string;
    issuer: string;
    discoveryUrl: string;
    audience: string;
    directory: string;
    provisioning: string;
    displayName: {
        en: string;
    };
    clearance: {
        groups: {
            map: {
                'Stratum-Checkout': ("premium" | "okta-checkout")[];
                'Stratum-Checkout-OnCall': ("premium" | "okta-checkout" | "okta-checkout-on-call")[];
                'Stratum-AccountTeam': ("premium" | "okta-account-management")[];
                'Stratum-AccountTeam-Lead': ("premium" | "okta-account-management" | "okta-account-team-lead")[];
            };
        };
        classifications: string[];
    };
};
/**
 * OKTA LINKS THE ACCOUNTS IT PROVISIONS (SPEC-CONNECTORS, "Linking from the identity provider's assignment"): the Okta entry's
 * `accountProvisioning`, added to it only where an operator's connector declares `provisionedBy` (README, "Before the demo"). An
 * example: the event source and origin are the deployer's own, `aws.partner/okta.com/<Okta subdomain>/<event source name>` and
 * `https://<Okta subdomain>.okta.com`.
 */
export declare const INTEGRATED_OKTA_ACCOUNT_PROVISIONING: {
    adapter: string;
    eventSource: string;
    apiOrigin: string;
};
/** The vendors the edition connects, each at most once: PagerDuty always, Slack and Zoom where the operator declares them. */
export declare const INTEGRATED_VENDORS: readonly ["pagerduty", "slack", "zoom"];
export type IntegratedVendor = (typeof INTEGRATED_VENDORS)[number];
/** A vendor's connector entry as `connectors.example.json` declares it, its vendor ids the deployer's placeholders. */
export declare function integratedExampleConnector(vendor: IntegratedVendor): Record<string, unknown>;
/** The `pagerduty` connector entry, as `connectors.example.json` declares it; its `eventSource` is the deployer's. */
export declare function integratedPagerDutyConnector(): Record<string, unknown>;
/** The capabilities the edition needs beside the client edition's. */
export declare const INTEGRATED_CAPABILITIES: readonly string[];
/**
 * THE EDITION'S CONNECTOR ENTRIES: the example PagerDuty entry alone, or the operator's own entries (their `connectors.json`, a copy
 * of the example with their vendor ids filled in), which must be of the edition's vendors, each at most once, PagerDuty among them.
 * Nothing here checks an id: the connector rules do that at synth, and the placeholders are refused there until they are filled.
 */
export declare function integratedConnectors(declared?: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>>;
/**
 * Everything the edition adds to `deploy.config.json`, as one fragment to compose: with the operator's own connector entries where
 * they are given (`integratedConnectors`). A slack connector brings the `notifications` capability, since its mirror rides the
 * notification fan-out and synth refuses it without.
 */
export declare function integratedDeployFragment(declared?: ReadonlyArray<Record<string, unknown>>): {
    capabilities: string[];
    issuers: Array<Record<string, unknown>>;
    connectors: Array<Record<string, unknown>>;
    conversationTypes: Record<string, ConversationTypeConfig>;
    membershipGroups: Record<string, string>;
};
/** This edition's conversation types: its service team's two and its customer messaging, each admitting Okta alone. */
export declare const INTEGRATED_CONVERSATION_TYPES: Record<string, ConversationTypeConfig>;
