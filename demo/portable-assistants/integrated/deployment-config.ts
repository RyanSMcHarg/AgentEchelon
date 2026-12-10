/**
 * THE INTEGRATED INCIDENT EDITION'S DEPLOYMENT CONFIGURATION (PLAN.md, "Deploying the editions"): only what this edition declares,
 * composed onto a deployment's own `deploy.config.json` by `npm run demo:integrated -- config`. It depends on no other demo: a
 * deployment runs the client edition alone, this edition on top of it, or this edition and the field-service demo together, and
 * each declares its own entries.
 *
 *  - `connectors` (the capability), so the Connectors stack stands up the PagerDuty receiver;
 *  - THE SERVICE TEAM THAT OWNS THE INCIDENT (`INTEGRATED_SERVICE_TEAM`, ../service-team.ts): the team that owns the PagerDuty
 *    service, here the Checkout service's team, holds its own standing conversation, its own incident conversations and the account
 *    team's customer messaging, at `premium`, declared as this deployment's conversation types (`conversationTypes`), with the
 *    membership groups they take their people from (`membershipGroups`). They are this edition's own, apart from the client
 *    edition's, and admit Okta alone (PLAN.md section 5.2), so composed onto the client edition's file they sit beside its types;
 *  - the Okta org's issuer entry with this edition's group mappings alone: Okta's service team and account team groups, each
 *    translated to `premium` and this edition's own groups. Never `admin`;
 *  - the `pagerduty` connector (`connectors.example.json` beside this file), at `premium`, whose partner event source carries the
 *    events of the PagerDuty service the team owns.
 * The edition declares no profiles: it runs at the client edition's `premium` with its ops assistant, and its workflows and templates
 * are the team's data on the Ops version (`npm run ops-assistant -- import --edition integrated`), on this edition's own
 * types.
 *
 * THE FIELD-SERVICE DEMO SIGNS IN THROUGH THE SAME OKTA ORG with an entry of the same id, its own groups mapped. Composing the two
 * takes the union of the group maps and classifications and refuses a group mapped two ways. Only where both are deployed: a
 * session takes the signing issuer's clearance alone, and a person in this edition's groups and the field-service groups at once
 * reaches `premium` and `field` together, which no classification declares, so they are vended nothing; keep the casts apart.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import type { ConversationTypeConfig } from '../../../backend/lib/config/conversation-types.js';
import { INTEGRATED_SERVICE_TEAM, serviceTeamDeployFragment } from '../service-team.js';

export { INTEGRATED_SERVICE_TEAM } from '../service-team.js';

/** This edition's service team, whose groups the Okta entry translates Okta's to. */
const T = INTEGRATED_SERVICE_TEAM;

/**
 * The Okta org (an example: the issuer, discovery URL and audience are the deployer's), with this edition's groups alone: the service
 * team, its on-call, the account team and its lead, each into `premium` and this edition's membership groups. Okta's own group names
 * are unchanged; only what they translate to is this edition's.
 */
export const INTEGRATED_OKTA_ISSUER = {
  id: 'okta',
  kind: 'oidc',
  issuer: 'https://example.okta.com/oauth2/default',
  discoveryUrl: 'https://example.okta.com/oauth2/default/.well-known/openid-configuration',
  audience: 'okta-spa-client-id',
  directory: 'claims',
  // ADMITTED AT FIRST SIGN-IN: Okta is the gate (the app's assignment and a mapped group), and the person's groups place
  // them in the team's conversations. A deployment that pre-assigns each subject instead declares 'provisioned-only' and runs
  // each subject through the admin route (`POST /users/provision`) before the first sign-in.
  provisioning: 'on-first-sign-in',
  displayName: { en: 'Sign in with Okta' },
  clearance: {
    groups: {
      map: {
        'Stratum-Checkout': [T.classification, T.group],
        'Stratum-Checkout-OnCall': [T.classification, T.group, T.onCallGroup],
        'Stratum-AccountTeam': [T.classification, T.accountGroup],
        'Stratum-AccountTeam-Lead': [T.classification, T.accountGroup, T.accountLeadGroup],
      },
    },
    // EVERYTHING `premium` GRANTS: the issuer's classifications bind what a group may clear, and a classification is kept only when
    // everything it grants sits inside them (`heldWithinIssuer`). The map names `premium` alone, so no group reaches `basic` or
    // `standard` on its own; listing them lets `premium` be held at all (declaring `premium` alone vended nothing on dev).
    classifications: ['basic', 'standard', T.classification],
  },
};

/**
 * OKTA LINKS THE ACCOUNTS IT PROVISIONS (SPEC-CONNECTORS, "Linking from the identity provider's assignment"): the Okta entry's
 * `accountProvisioning`, added to it only where an operator's connector declares `provisionedBy` (README, "Before the demo"). An
 * example: the event source and origin are the deployer's own, `aws.partner/okta.com/<Okta subdomain>/<event source name>` and
 * `https://<Okta subdomain>.okta.com`.
 */
export const INTEGRATED_OKTA_ACCOUNT_PROVISIONING = {
  adapter: 'okta',
  eventSource: 'aws.partner/okta.com/example/ae-account-provisioning',
  apiOrigin: 'https://example.okta.com',
};

/** The vendors the edition connects, each at most once: PagerDuty always, Slack and Zoom where the operator declares them. */
export const INTEGRATED_VENDORS = ['pagerduty', 'slack', 'zoom'] as const;
export type IntegratedVendor = (typeof INTEGRATED_VENDORS)[number];

/** A vendor's connector entry as `connectors.example.json` declares it, its vendor ids the deployer's placeholders. */
export function integratedExampleConnector(vendor: IntegratedVendor): Record<string, unknown> {
  const example = JSON.parse(readFileSync(join(__dirname, 'connectors.example.json'), 'utf8')) as { connectors: Array<Record<string, unknown>> };
  const entry = example.connectors.find((c) => c.vendor === vendor);
  if (!entry) throw new Error(`connectors.example.json declares no ${vendor} connector`);
  return entry;
}

/** The `pagerduty` connector entry, as `connectors.example.json` declares it; its `eventSource` is the deployer's. */
export function integratedPagerDutyConnector(): Record<string, unknown> {
  return integratedExampleConnector('pagerduty');
}

/** The capabilities the edition needs beside the client edition's. */
export const INTEGRATED_CAPABILITIES: readonly string[] = ['connectors'];

/**
 * THE EDITION'S CONNECTOR ENTRIES: the example PagerDuty entry alone, or the operator's own entries (their `connectors.json`, a copy
 * of the example with their vendor ids filled in), which must be of the edition's vendors, each at most once, PagerDuty among them.
 * Nothing here checks an id: the connector rules do that at synth, and the placeholders are refused there until they are filled.
 */
export function integratedConnectors(declared?: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (!declared) return [integratedPagerDutyConnector()];
  const vendors = declared.map((c) => String(c.vendor));
  const stray = vendors.find((v) => !(INTEGRATED_VENDORS as readonly string[]).includes(v));
  if (stray) throw new Error(`the edition connects ${INTEGRATED_VENDORS.join(', ')}; "${stray}" is not one of them`);
  if (new Set(vendors).size !== vendors.length) throw new Error('the edition declares each vendor\'s connector once');
  if (!vendors.includes('pagerduty')) throw new Error('the edition\'s connectors include its pagerduty connector, which receives the events a zoom connector\'s sends are recorded beside');
  return declared.map((c) => ({ ...c }));
}

/**
 * Everything the edition adds to `deploy.config.json`, as one fragment to compose: with the operator's own connector entries where
 * they are given (`integratedConnectors`). A slack connector brings the `notifications` capability, since its mirror rides the
 * notification fan-out and synth refuses it without.
 */
export function integratedDeployFragment(declared?: ReadonlyArray<Record<string, unknown>>): {
  capabilities: string[];
  issuers: Array<Record<string, unknown>>;
  connectors: Array<Record<string, unknown>>;
  conversationTypes: Record<string, ConversationTypeConfig>;
  membershipGroups: Record<string, string>;
} {
  const connectors = integratedConnectors(declared);
  // OKTA'S ASSIGNMENTS LINK THE ACCOUNTS, where the operator's connectors say Okta provisions them; the proof-based links otherwise.
  const provisioned = connectors.some((c) => (c.provisionedBy as { issuer?: unknown } | undefined)?.issuer === INTEGRATED_OKTA_ISSUER.id);
  return {
    capabilities: [...INTEGRATED_CAPABILITIES, ...(connectors.some((c) => c.vendor === 'slack') ? ['notifications'] : [])],
    issuers: [provisioned ? { ...INTEGRATED_OKTA_ISSUER, accountProvisioning: INTEGRATED_OKTA_ACCOUNT_PROVISIONING } : INTEGRATED_OKTA_ISSUER],
    connectors,
    ...serviceTeamDeployFragment(undefined, INTEGRATED_SERVICE_TEAM),
  };
}

/** This edition's conversation types: its service team's two and its customer messaging, each admitting Okta alone. */
export const INTEGRATED_CONVERSATION_TYPES: Record<string, ConversationTypeConfig> = serviceTeamDeployFragment(undefined, INTEGRATED_SERVICE_TEAM).conversationTypes;
