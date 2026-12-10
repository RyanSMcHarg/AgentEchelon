/**
 * THE CONNECTOR REGISTRY: which external vendors a deployment integrates with, and what each one may do.
 *
 * A **connector** is one integration to one external vendor (PagerDuty, Salesforce), declared as data in
 * `deploy.config.json` (`connectors`) beside the `connectors` capability. It is broad per vendor: one
 * connector may resolve participants, receive the vendor's events and act for a person, and the runtime
 * consumes those generically from the entry, never through a `switch (vendor)` in a handler. Adding a
 * connector of a built vendor is one entry here and one secret; adding a vendor is one vendor definition
 * below and one adapter in `lambda/src/lib/connectors/`.
 *
 * ── A CONNECTOR NAMES A PERSON AND NEVER AUTHENTICATES ONE (K1, K2) ──────────────────────────────
 *
 * Every human authenticates through a registry issuer (`lib/config/issuers.ts`). A connector only resolves
 * and reads. A person a vendor names is reached through `Identities` (`<namespace>|<vendor user id>`) and
 * never by an email address: the vendor adapters do not read one. The namespace is `personIssuer`, the
 * registry issuer whose declared subject IS the vendor's immutable user id (the same single sign-on, V8),
 * or the connector's own id, for a row the person adds for their vendor account from a session already
 * pinned to them (P-13). A person with neither is reached by an invitation (M-10); a connector issuing one
 * is **NOT BUILT**, so such a person is recorded as unresolved and nothing more.
 *
 * ── ADMISSION NEEDS BOTH SETS TO INCLUDE IT (K4) ─────────────────────────────────────────────────
 *
 * A connector that receives events declares the `classification` of the conversations those events
 * concern. A person it resolves is admitted only when what they hold reaches that classification, read
 * through their issuers' clearance sources, each within its issuer's classifications (`Directory.clearanceOf`).
 * Synth refuses a connector whose `personIssuer` classifications cannot reach its classification at all.
 *
 * ── VENDOR EVENTS ARRIVE THROUGH THE VENDOR'S EVENTBRIDGE PARTNER EVENT SOURCE (K5) ─────────────
 *
 * A connector that `subscribes` to vendor events declares its `eventSource`, the full name of the Amazon
 * EventBridge partner event source the vendor created in this account (Salesforce Event Relay,
 * `aws.partner/salesforce.com/<org id>/<relay id>`; PagerDuty's EventBridge integration,
 * `aws.partner/pagerduty.com/<subdomain>-<name>`). The partner event bus of that source carries one rule
 * per connector, pinned to the declared source and the subscribed events, whose one target is the
 * receiver. Such a vendor reaches no HTTP route: there is no webhook, no unauthenticated vendor route and
 * no signing secret, because EventBridge delivers only what the vendor's own partner integration put on the
 * bus. Each event is still recorded by its vendor event id, so a replay is dropped.
 *
 * `IngressApi` is the HTTP API for a vendor with no EventBridge integration, a route only where a connector of that vendor is
 * declared: the `twilio` connector's signed webhook routes (`twilio-ingress.ts`) and the `zoom` connector's
 * (`zoom-ingress.ts`), each verifying the request's own signature before it reads anything, and the `slack` connector's
 * (`slack-ingress.ts`), which holds no Slack secret and queues the raw signed bytes for the person vend, the one holder of the
 * signing secret, to verify.
 *
 * ── PER-PERSON GRANTS (K3) ───────────────────────────────────────────────────────────────────────
 *
 * A connector that declares `grants` may act for a person through that person's own OAuth grant, so the
 * vendor's sharing rules apply. Grants are kept in a KMS-encrypted table keyed by person id, revocable by
 * the person, and revoked at the vendor during offboarding.
 *
 * ── A PERSON LINKS THEIR OWN VENDOR ACCOUNT (P-13, C9, C10) ─────────────────────────────────────
 *
 * A connector that declares `link` lets a person add the row `<connector id>|<vendor user id>` for their own vendor account, from a
 * session already pinned to them: the vendor's OAuth (authorization code with PKCE S256 and a single-use `state` bound to the
 * person and the connector) proves the account, and the vendor's own "who am I" answer names its user id
 * (`lambda/src/lib/vendor-account-link.ts`). The vendor's endpoints are fixed in its definition (`link`), never read from a
 * declaration, a request or a response, and the redirect URI is the one the entry declares. No person token is kept: the token
 * the exchange returns is used for the one "who am I" call and revoked at the vendor. Outbound calls run as the integration.
 *
 * ── SECRETS ──────────────────────────────────────────────────────────────────────────────────────
 *
 * Never inline and never shared across connectors. A connector that takes per-person grants reads one
 * Secrets Manager secret the operator creates (so a teardown never deletes a vendor credential):
 * `<instance>/connector/<id>/oauth-client` (`clientId`, `clientSecret`). Each function is granted only the
 * secrets of the connectors it serves. Receiving events needs no secret: the partner event source is the
 * vendor's authenticated channel into this account.
 */
import { CORE_RELAY_TRANSPORTS, type RelayTransport } from '../../lambda/src/lib/relay-vias';
import { provisionedByErrors, type ProvisionedBy } from './idp-provisioning';
import { OUTBOUND_FROM, PAGERDUTY_OUTBOUND, ZOOM_OUTBOUND, ZOOM_USER_ID, isZoomJoinAuth, outboundDeclarationErrors, type VendorOutbound, type ZoomJoinAuth } from '../../lambda/src/lib/connectors/outbound';

// ── THE OPEN KEY SETS ───────────────────────────────────────────────────────────────────────────

/** Vendor key. Open, so a vendor added later is not a type change; synth refuses one not built. */
export type ConnectorVendor = 'pagerduty' | 'salesforce' | 'amazon-connect' | 'twilio' | 'slack' | 'zoom' | 'google-calendar' | (string & {});

/**
 * What a connector does. Open, and a consumer ignores one it does not know.
 *  - `resolveParticipant`: a person the vendor names (an assignee, a record owner) is resolved to an
 *    AppInstanceUser through `Identities`.
 *  - `ingest`: the vendor's events arrive through its EventBridge partner event source.
 *  - `actForPerson`: the connector reads as a person, through their own grant.
 *  - `lookupRole`: who holds a role the vendor keeps (who is on call, a record's owner), for a participant role's
 *    `resolveVia` source (DESIGN-CONVERSATION-TYPES section 6.1). No vendor adapter implements it, so a connector
 *    entry declaring it is refused, and so is a `resolveVia` source; **NOT BUILT**.
 *  - `provideComms`: the vendor carries texts and calls for a conversation (the `twilio` connector), its deliveries arriving on
 *    `IngressApi` and resolved through a watched key, never through a number.
 *  - `syncRecord`, `fetchContext`: declared by conversation types; **NOT BUILT**.
 */
export type ConnectorCapability =
  | 'resolveParticipant'
  | 'ingest'
  | 'actForPerson'
  | 'lookupRole'
  | 'syncRecord'
  | 'fetchContext'
  | 'provideComms'
  | (string & {});

/** A conversation TYPE's reference to a connector, and which of its capabilities that type relies on. */
export interface ConnectorRef {
  connectorId: string;
  use?: ConnectorCapability[];
}

/** A conversation INSTANCE's binding to one external record (an incident, a lead), by reference. */
export interface ExternalRef {
  connectorId: string;
  system: ConnectorVendor;
  recordId: string;
  url?: string;
}

// ── THE VENDORS ─────────────────────────────────────────────────────────────────────────────────

/** A vendor's OAuth endpoints for a per-person grant. `{base}` is the connector's `loginUrl`. */
export interface GrantEndpoints {
  tokenUrl: string;
  revokeUrl: string;
  /** How the revoke call authenticates: the client credentials in the form, or the token alone. */
  revokeAuth: 'client-credentials' | 'token-only';
  /** Default for `loginUrl`, when the endpoints are templated on it. */
  defaultLoginUrl?: string;
  /**
   * Where a person's browser is sent to grant, when this platform starts the grant (`POST /connectors/{id}/grant/start`). Absent:
   * the client builds the authorization request itself.
   */
  authorizeUrl?: string;
  /** The vendor's own parameters on that request (for a refresh token, Google's `access_type=offline` and `prompt=consent`). */
  authorizeParams?: Readonly<Record<string, string>>;
  /** The scopes asked for where an entry names none. */
  defaultScopes?: readonly string[];
  /** The only scopes an entry may name: a grant of this vendor never reaches further. Absent: any. */
  allowedScopes?: readonly string[];
}

/**
 * A vendor's endpoints for LINKING a person's account (`link` on a connector entry). Each is a fixed vendor host: the linking flow
 * calls no other address, and nothing a declaration, a request or a vendor answer carries names one.
 */
export interface VendorLinkEndpoints {
  /** Where the person's browser is sent to authorize. */
  authorizeUrl: string;
  /** Where the code is exchanged, with the PKCE verifier and the connector's OAuth client. */
  tokenUrl: string;
  /** Where the token the exchange returned is revoked once it has named the account. */
  revokeUrl: string;
  /** The vendor's "who am I": a GET with the token, answering the account's own user id. */
  whoAmIUrl: string;
  /** The `Accept` header the "who am I" call sends. */
  whoAmIAccept: string;
  /** Where the user id is in the "who am I" answer, as a path of object keys. */
  userIdAt: readonly string[];
  /** The shape every user id of the vendor has. An answer naming anything else is refused. */
  userId: RegExp;
  /** The scopes asked for when the entry names none: the least that lets "who am I" answer. */
  scopes: readonly string[];
  /** The vendor's name as a person reads it on a button and a card ("Connect PagerDuty"): a product name, never translated. */
  name: string;
  /**
   * Where the account's display name is in the "who am I" answer, as a path of object keys, shown on the confirmation a link started
   * from a client surface asks for. Absent, or an answer without it, the card names the account by its user id alone.
   */
  userNameAt?: readonly string[];
  /**
   * How the token and revoke calls present the connector's OAuth client: in the form (absent), or as HTTP Basic (`basic`), for a
   * vendor that takes it only that way (Zoom).
   */
  clientAuth?: 'http-basic';
}

/**
 * How a vendor's events reach EventBridge: the partner event source it creates, and how an event type a
 * connector subscribes to appears in the event, so the rule can match exactly the subscribed events.
 */
export interface VendorEventSource {
  /** The partner event source name prefix the vendor owns: `aws.partner/<vendor domain>/`. */
  prefix: string;
  /** The whole name, prefix included. A declared `eventSource` that does not match is refused at synth. */
  pattern: RegExp;
  /** The shape of the name, for the refusal. */
  shape: string;
  /**
   * Where the subscribed event type is in the event:
   *  - `detail-type`: the event's `detail-type` is the type (Salesforce: the Platform Event or Change Data
   *    Capture channel's API name);
   *  - `detail.event`: every event has the one `detail-type` below and the type is `detail.event` (PagerDuty);
   *  - `detail.eventType`: an AWS service's own event on the account's default bus, whose type is `detail.eventType`
   *    under the `detail-type` values below (Amazon Connect's contact events).
   */
  typeAt: 'detail-type' | 'detail.event' | 'detail.eventType';
  /** With `typeAt: 'detail.event'`: the one `detail-type` the vendor sends. */
  detailType?: string;
  /** With `typeAt: 'detail.eventType'`: every `detail-type` the service sends its events under. */
  detailTypes?: readonly string[];
  /** The events arrive on the account's default bus rather than a partner event bus, so the rule is built there. */
  defaultBus?: boolean;
}

export interface VendorDefinition {
  vendor: ConnectorVendor;
  summary: string;
  /** The capabilities this vendor's adapter implements. */
  capabilities: readonly ConnectorCapability[];
  /** The partner event source its events arrive through. Absent for a vendor whose deliveries arrive on `IngressApi` (Twilio). */
  eventSource?: VendorEventSource;
  /**
   * The vendor event types a connector of this vendor may subscribe to: a fixed list, or, for a vendor
   * whose event types are the customer's own channels (Salesforce), the shape every one of them has.
   */
  events: readonly string[] | { pattern: RegExp; shape: string };
  /** How a person the vendor names becomes a subject, for the `Identities` key. */
  subject: string;
  grants?: GrantEndpoints;
  /** How a person links their account of this vendor (`link` on an entry). Absent: no entry of it may declare `link`. */
  link?: VendorLinkEndpoints;
  /**
   * The transports this vendor relays into a conversation (`relay-vias.ts`): a deployment declaring a connector of it carries
   * each, so the relay identity is built, a type's `relays` takes effect and the archive records the transport. Absent: none.
   */
  transports?: readonly RelayTransport[];
  /**
   * The events a connector of this vendor may send (SPEC-CONNECTORS FR14, ADR-069 decision 6), each with typed fields and never
   * free text (`lambda/src/lib/connectors/outbound.ts`). Absent: no entry of it may declare `sends`.
   */
  outbound?: VendorOutbound;
  /**
   * THE SHAPE OF THE VENDOR'S OWN ID FOR THE SERVICE ITS RECORDS ARE RAISED ON, where its adapter reads one from a trusted event
   * (PagerDuty's `incident.service.id`). Present: an entry of it may declare `services`, the CloudWatch alarms that page each service.
   */
  serviceId?: RegExp;
}

/** PagerDuty's id for a service (`P...`), the same shape as its other object ids. */
export const PAGERDUTY_SERVICE_ID = /^P[A-Z0-9]{5,13}$/;

/** Google's free/busy scope: the one scope a `google-calendar` grant asks for or may name. */
export const GOOGLE_FREEBUSY_SCOPE = 'https://www.googleapis.com/auth/calendar.freebusy';

/** The vendors that are built: an adapter exists for each in `lambda/src/lib/connectors/`. */
/** The most principals an app connector's bus admits. */
export const MAX_APP_PRINCIPALS = 5;

export const VENDORS: Readonly<Record<'pagerduty' | 'salesforce' | 'app' | 'amazon-connect' | 'twilio' | 'slack' | 'zoom' | 'google-calendar', VendorDefinition>> = {
  // A WORKSPACE PEOPLE WORK IN (integrated edition PLAN, Phases 3 and 4): its signed deliveries arrive on `IngressApi`
  // (`slack-ingress.ts`), which holds no Slack secret, and are queued for the person vend, the one holder of the connector's
  // signing secret (DESIGN-CONNECTOR-PERSON-MESSAGES 6.1). An entry declares the one classification it serves (C8, tenet D12), and
  // the workspaces and apps whose deliveries are accepted. Its people are `slack|<user id>` rows, linked from a pinned session.
  slack: {
    vendor: 'slack',
    summary: 'A workspace people work in: its signed deliveries are queued unread for the person vend, which alone holds the signing secret',
    capabilities: [],
    events: [],
    subject: "the Slack user id (`U...`) under the connector's own namespace, linked from a session already pinned to the person",
  },
  // MEETINGS ON ZOOM (integrated edition PLAN, Phases 3 and 5): its signed webhooks arrive on `IngressApi` (`zoom-ingress.ts`),
  // which verifies each with the connector's webhook secret token and claims it once. Machine events, kept on the relay.
  zoom: {
    vendor: 'zoom',
    summary: 'Meetings on Zoom: its signed webhook events are verified and claimed once at the ingress; a participant resolves only through Identities',
    capabilities: ['resolveParticipant'],
    events: [],
    subject: "the Zoom user id under the connector's own namespace; a participant with no row is unattributed, never matched by name or email",
    // A MEETING'S LINES (started, ended, a participant joined or left, its transcript) are the record's, posted by the relay, never a turn.
    transports: [{ via: 'zoom', turn: false }],
    // ZOOM'S USER OAUTH (authorization code with PKCE; its client as HTTP Basic) and its REST API's `GET /v2/users/me`, which answers
    // `{ id }` for the user the token was issued to. **UNVERIFIED** against a live Zoom app: the scope name and the id's shape.
    link: {
      authorizeUrl: 'https://zoom.us/oauth/authorize',
      tokenUrl: 'https://zoom.us/oauth/token',
      revokeUrl: 'https://zoom.us/oauth/revoke',
      whoAmIUrl: 'https://api.zoom.us/v2/users/me',
      whoAmIAccept: 'application/json',
      userIdAt: ['id'],
      userId: ZOOM_USER_ID,
      scopes: ['user:read:user'],
      name: 'Zoom',
      // **UNVERIFIED** against a live Zoom app: that `display_name` is answered under `user:read:user`.
      userNameAt: ['display_name'],
      clientAuth: 'http-basic',
    },
    // ONE MEETING CREATED FOR THE ASKING CONVERSATION, as the connector's Server-to-Server OAuth app (`ZOOM_OUTBOUND`).
    outbound: ZOOM_OUTBOUND,
  },
  // TEXTS AND CALLS FOR A CONVERSATION (SPEC-TELEPHONY, DESIGN-TELEPHONY): no event source; its signed webhooks arrive on
  // `IngressApi` (`twilio-ingress.ts`), and each resolves to a conversation and a member through a watched key (`sms-route`,
  // `call-leg`). Its one credential is the account's auth token, in the connector's own secret (FR12); it names no person.
  twilio: {
    vendor: 'twilio',
    summary: 'Texts and calls for a conversation, from deployment-owned numbers: each delivery resolves through a watched key, never a number',
    capabilities: ['provideComms'],
    events: [],
    // A text is its person's turn; a call's line, like a meeting's, is the record's (`isTurnVia`).
    transports: [{ via: 'sms', turn: true }, { via: 'call', turn: false }],
    subject: 'none: a Twilio delivery names no person, and resolves to a member only through the route or leg the conversation watches',
  },
  // A CONTACT CENTER THAT ROUTES WORK TO PEOPLE, while the conversation stays the platform's (DESIGN-AMAZON-CONNECT): its
  // contact events arrive on the account's default bus from `aws.connect`, each about one contact, and a contact connected to
  // an agent names that agent by their Connect user id, resolved through `Identities` under the connector's `personIssuer`.
  // The connector starts a task in its one declared contact flow (`contactCenter`), and its rule matches its one instance.
  'amazon-connect': {
    vendor: 'amazon-connect',
    summary: 'Contact-center routing: a task routes a conversation to an agent, who is added to the conversation; Connect carries no conversation',
    capabilities: ['resolveParticipant', 'ingest'],
    eventSource: {
      prefix: 'aws.connect',
      pattern: /^aws\.connect$/,
      shape: 'aws.connect',
      typeAt: 'detail.eventType',
      detailTypes: ['Amazon Connect Contact Event'],
      defaultBus: true,
    },
    events: ['INITIATED', 'QUEUED', 'CONNECTED_TO_AGENT', 'DISCONNECTED', 'COMPLETED'],
    subject: "the Connect user id of the agent (the last segment of agentInfo.agentArn), provisioned under the personIssuer for that agent's person",
  },
  // THE DEPLOYMENT'S OWN APPLICATION (WT84): a connector over a bus of its own, whose resource policy admits `PutEvents` from
  // the app's declared principal and declared source only (`appPrincipal`, `connectors-stack.ts`). An event names its people by
  // the app's own immutable user id and may name the conversation it concerns, which only this vendor's facts carry.
  app: {
    vendor: 'app',
    summary: "The deployment's own application, over its own event bus: an event names its people by the app's user id, and may name its conversation",
    capabilities: ['resolveParticipant', 'ingest'],
    eventSource: {
      prefix: 'ae.app.',
      pattern: /^ae\.app\.[a-z0-9][a-z0-9-]{0,39}$/,
      shape: 'ae.app.<name>',
      typeAt: 'detail-type',
    },
    events: { pattern: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, shape: 'an event name of letters, digits, ".", "_" and "-"' },
    subject: "the app's own immutable user id for each person it names",
  },
  pagerduty: {
    vendor: 'pagerduty',
    summary: 'On-call and incidents: an incident event names its assignees, each resolved through Identities',
    capabilities: ['resolveParticipant', 'ingest', 'actForPerson'],
    // PagerDuty's Amazon EventBridge integration (a service extension): every event has the detail-type
    // `PagerDuty Webhook`, and its detail is the webhook message, whose `event` is the type.
    eventSource: {
      prefix: 'aws.partner/pagerduty.com/',
      pattern: /^aws\.partner\/pagerduty\.com\/[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/,
      shape: 'aws.partner/pagerduty.com/<subdomain>-<event source name>',
      typeAt: 'detail.event',
      detailType: 'PagerDuty Webhook',
    },
    events: [
      'incident.trigger',
      'incident.acknowledge',
      'incident.unacknowledge',
      'incident.resolve',
      'incident.assign',
      'incident.escalate',
      'incident.delegate',
      'incident.annotate',
    ],
    subject: 'the PagerDuty user id (`P...`) of each assignee',
    // AN INCIDENT'S SERVICE (`incident.service.id`), by PagerDuty's id for it: what a declared service's alarms are linked by.
    serviceId: PAGERDUTY_SERVICE_ID,
    grants: {
      tokenUrl: 'https://identity.pagerduty.com/oauth/token',
      revokeUrl: 'https://identity.pagerduty.com/oauth/revoke',
      revokeAuth: 'client-credentials',
    },
    // PagerDuty's user OAuth (authorization code with PKCE) and its REST API's `GET /users/me`, which answers `{ user: { id } }`
    // for the user the token was issued to.
    link: {
      authorizeUrl: 'https://identity.pagerduty.com/oauth/authorize',
      tokenUrl: 'https://identity.pagerduty.com/oauth/token',
      revokeUrl: 'https://identity.pagerduty.com/oauth/revoke',
      whoAmIUrl: 'https://api.pagerduty.com/users/me',
      whoAmIAccept: 'application/vnd.pagerduty+json;version=2',
      userIdAt: ['user', 'id'],
      userId: /^P[A-Z0-9]{5,20}$/,
      scopes: ['read'],
      name: 'PagerDuty',
      userNameAt: ['user', 'name'],
    },
    // ITS REST API, AS THE INTEGRATION (ADR-069 decision 12): resolve, acknowledge and a milestone note, with the connector's own
    // service secret and the declared `From` address PagerDuty requires on every write.
    outbound: PAGERDUTY_OUTBOUND,
  },
  salesforce: {
    vendor: 'salesforce',
    summary: 'Leads and cases: a record event names its owner by org and user id, resolved through Identities (V8)',
    capabilities: ['resolveParticipant', 'ingest', 'actForPerson'],
    // Salesforce Event Relay: the source names the org and the relay, and the detail-type is the API name
    // of the relayed channel's event, a Platform Event (`Lead_Assigned__e`) or a Change Data Capture event
    // (`LeadChangeEvent`, `Invoice__ChangeEvent`).
    eventSource: {
      prefix: 'aws.partner/salesforce.com/',
      pattern: /^aws\.partner\/salesforce\.com\/00D[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?\/[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/,
      shape: 'aws.partner/salesforce.com/<organization id, 00D...>/<event relay id>',
      typeAt: 'detail-type',
    },
    events: {
      pattern: /^[A-Za-z][A-Za-z0-9_]{0,79}(?:__e|ChangeEvent)$/,
      shape: 'the API name of a Platform Event (`<Name>__e`) or a Change Data Capture event (`<Object>ChangeEvent`, `<Object>__ChangeEvent`)',
    },
    subject: '`<organizationId>:<userId>` of the record owner, the subject a Salesforce-signed sign-in carries',
    grants: {
      tokenUrl: '{base}/services/oauth2/token',
      revokeUrl: '{base}/services/oauth2/revoke',
      revokeAuth: 'token-only',
      defaultLoginUrl: 'https://login.salesforce.com',
    },
  },
  // ONE PERSON'S CALENDAR, READ AS FREE AND BUSY ALONE (DESIGN-MEETING-REQUESTS, owner decisions 1 and 2): the person grants it
  // themselves, and the grant asks `calendar.freebusy` and nothing else, so no token this platform holds can read an event's title,
  // attendees or place, or write one. Offline, so the reader refreshes the access token from the sealed refresh token.
  'google-calendar': {
    vendor: 'google-calendar',
    summary: 'A person\'s Google Calendar, read as busy times alone through their own grant',
    capabilities: ['actForPerson'],
    events: [],
    subject: 'none: the calendar is the granting person\'s own',
    grants: {
      tokenUrl: 'https://oauth2.googleapis.com/token',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      revokeAuth: 'token-only',
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      authorizeParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false' },
      defaultScopes: [GOOGLE_FREEBUSY_SCOPE],
      allowedScopes: [GOOGLE_FREEBUSY_SCOPE],
    },
  },
};

/** Vendors the registry recognizes and synth refuses, each with why. */
/**
 * EVERY TRANSPORT A CONVERSATION TYPE MAY NAME IN `relays`: the core's (an email reply) and each built vendor's own (`transports`).
 * A type naming one may relay it; it relays it only in a deployment that carries it (`deploymentRelayTransports`).
 */
export function knownRelayVias(): string[] {
  return [...new Set([...CORE_RELAY_TRANSPORTS, ...Object.values(VENDORS).flatMap((v) => v.transports ?? [])].map((t) => t.via))];
}

/**
 * THE TRANSPORTS A DEPLOYMENT CARRIES: an email reply where it declares `notifications` with a `replyDomain`, and each transport of
 * each declared connector's vendor. Empty where it carries none: then no relay identity is built and no conversation adds one.
 */
export function deploymentRelayTransports(a: { emailReplies: boolean; connectors: ReadonlyArray<Pick<ConnectorConfig, 'vendor'>> }): RelayTransport[] {
  const out: RelayTransport[] = a.emailReplies ? [...CORE_RELAY_TRANSPORTS] : [];
  for (const c of a.connectors) {
    for (const t of (VENDORS as Record<string, VendorDefinition>)[c.vendor]?.transports ?? []) if (!out.some((o) => o.via === t.via)) out.push(t);
  }
  return out;
}

export const NOT_BUILT_VENDORS: Readonly<Record<string, string>> = {
  servicenow: 'the ServiceNow connector is NOT BUILT',
  'aws-support': 'the AWS Support connector is NOT BUILT',
  'jira-servicedesk': 'the Jira Service Management connector is NOT BUILT',
  servicetitan: 'the ServiceTitan connector is NOT BUILT',
};

/** Capabilities an entry may declare that no adapter performs yet. */
const NOT_BUILT_CAPABILITIES: Readonly<Record<string, string>> = {
  syncRecord: 'syncRecord is NOT BUILT: no connector writes a vendor record',
  fetchContext: 'fetchContext is NOT BUILT: no connector reads into a conversation',
  provideComms: 'provideComms is built for the twilio connector alone',
};

// ── THE ENTRY ───────────────────────────────────────────────────────────────────────────────────

export interface ConnectorConfig {
  /** Registry id: the receiving rule's name, the secret's name and the `Identities` namespace. */
  id: string;
  vendor: ConnectorVendor;
  /** What this deployment uses it for. Default: every capability its vendor implements. */
  capabilities?: ConnectorCapability[];
  /** The vendor event types it receives (K5). Absent: no rule, and no receiver for it. */
  subscribes?: string[];
  /**
   * Required with `subscribes`: the full name of the vendor's EventBridge partner event source, which is
   * also the name of the partner event bus it is associated with (`aws.partner/salesforce.com/<org>/<relay>`,
   * `aws.partner/pagerduty.com/<subdomain>-<name>`). The rule matches this source and nothing else.
   */
  eventSource?: string;
  /** The classification of the conversations its events concern; every person it names is admitted against it (K4). */
  classification?: string;
  /** The registry issuer whose declared subject is this vendor's user id (V8). Absent: the connector's own namespace. */
  personIssuer?: string;
  /** Per-person grants (K3): the redirect URIs a client may complete the vendor's authorization on. */
  grants?: { redirectUris: string[]; scopes?: string[] };
  /**
   * A person links their own vendor account (P-13): the one redirect URI the vendor returns the person's browser to, a client page
   * that completes the link on the person's own session, and the scopes asked for (default: the vendor's least).
   * `surfaceRedirectUri`: where the vendor returns a person who started from a client surface's app home (Slack), with no AgentEchelon
   * session in the browser: the person pages' `/connectors/<id>/link/return` alone (`VENDOR_RETURN_PATH`, the `PersonPagesUrl` output). Its
   * base also names the Sign in with Slack redirect the surface's app declares for it (`vendorSignedInUriOf`). Absent, the app home offers no
   * button for this connector.
   */
  link?: { redirectUri: string; scopes?: string[]; surfaceRedirectUri?: string };
  /** Salesforce: the org's login URL (`https://<my-domain>.my.salesforce.com`). Default `https://login.salesforce.com`. */
  loginUrl?: string;
  /**
   * The amazon-connect connector only, and required for it: the one instance it reads events from and starts tasks in, the one
   * contact flow every task it starts runs (which puts the task in its queue), and the chat app origin a task's link opens.
   */
  contactCenter?: ContactCenterSettings;
  /**
   * The app connector only, and required where it subscribes (WT84): the IAM principal ARN of the deployment's own application, or
   * up to `MAX_APP_PRINCIPALS` of them where more than one of its functions puts events, the only principals its bus admits
   * `PutEvents` from. Every other principal in the account is denied by the bus's own policy.
   */
  appPrincipal?: string | string[];
  /**
   * The app connector only: a person its events name in its `personIssuer`, an issuer that mints at first sign-in, is made known now
   * if they are not yet, exactly as their first sign-in would make them (DESIGN-EVENT-TARGETS section 14.5). So the app's own sign-up
   * creates the person, and everything its events start is in place at that first sign-in.
   */
  createsPeople?: boolean;
  /** The twilio connector only, and required for it: its account, its pool of deployment-owned numbers and its classification. */
  telephony?: TelephonySettings;
  /** The slack connector only, and required for it: the one classification it serves, and the workspaces and apps it accepts. */
  slack?: SlackSettings;
  /** The zoom connector only, and required for it: the one classification it serves, and the accounts it accepts. */
  zoom?: ZoomSettings;
  /**
   * THE EVENTS IT SENDS (SPEC-CONNECTORS FR14, ADR-069 decision 6): names its vendor declares (`outbound`), and, where the vendor
   * requires one, the address every request acts as (`from`, PagerDuty's `From`), a declared value and never a step's or a person's.
   * Requires `subscribes`: each send is recorded beside the receiver's record, where the receiver recognizes its echo.
   */
  sends?: { events: string[]; from?: string };
  /**
   * THE CLOUDWATCH ALARMS THAT PAGE EACH OF THE VENDOR'S SERVICES (ADR-069 decision 13), declared by the deployment and never read from
   * an event: each service by the vendor's own id for it (`VendorDefinition.serviceId`), each alarm by its full ARN, of this deployment's
   * own partition, account and region. A record raised on a declared service is linked to the declared alarm CloudWatch confirms is in
   * ALARM (`lambda/src/lib/connectors/alarm-link.ts`), and the receiver's alarm read reaches these ARNs alone.
   */
  services?: DeclaredService[];
  /**
   * THE IDENTITY PROVIDER PROVISIONS THIS VENDOR'S ACCOUNTS (SPEC-CONNECTORS, "Linking from the identity provider's assignment"): the
   * issuer declaring `accountProvisioning`, its app instance that provisions them, the app user's field holding the vendor user id,
   * and for Slack the workspace. Its assignments link and unlink the connector's own rows; the proof-based links stay the fallback.
   */
  provisionedBy?: ProvisionedBy;
}

/** One vendor service and the CloudWatch alarms that page it, each by its ARN. */
export interface DeclaredService {
  /** The vendor's own id for the service (PagerDuty's `P...`). */
  id: string;
  /** The alarms whose notifications raise its records: one to ten full CloudWatch alarm ARNs. */
  alarms: string[];
}

/** A twilio connector's account and pool (DESIGN-TELEPHONY section 3). */
export interface TelephonySettings {
  /** The Twilio account SID (`AC` and 32 hex digits). Not a secret: it names the account the auth token signs for. */
  accountSid: string;
  /** The deployment-owned numbers (E.164) a route or a leg is placed from. A member's own number is never a sender. */
  numbers: string[];
  /** The classification of the conversations its routes and legs are watched in, and the key family they are claimed under. */
  classification: string;
  /**
   * The number (E.164) a phone verification call is placed from (`guest.registration.phoneVerification: { connector }`), and only
   * that call. Never one of `numbers`: a code never comes from the line a conversation uses, so a person never mistakes one for the other.
   */
  verificationNumber?: string;
  /**
   * The deployment's spend limits on calls (`call-limits.ts`, SPEC-TELEPHONY FR20), and how long a caller into support is held for an
   * agent (`holdMinutes`, at most 60, DESIGN-AMAZON-CONNECT CC11), and the texts its sender sends in an hour (`textsPerHour`),
   * each a positive whole number; what is left
   * out takes its default (`DEFAULT_CALL_LIMITS`), so no deployment's calls are unlimited.
   */
  limits?: { callMinutesPerHour?: number; concurrentCalls?: number; holdMinutes?: number; textsPerHour?: number };
}

/**
 * A slack connector's one classification and what it accepts (integrated edition PLAN, Phase 3). ONE CLASSIFICATION PER CONNECTOR,
 * AND EACH APP IN ONE CONNECTOR (C8, tenet D12): an app's signing secret then sits in one classification's vend alone, so a secret
 * taken from one vend forges nothing for another classification.
 */
export interface SlackSettings {
  classification: string;
  /** The workspaces (`team_id`, `T...` or an Enterprise Grid `E...`) whose deliveries are accepted. */
  teamIds: string[];
  /** The Slack apps (`api_app_id`, `A...`) whose deliveries are accepted: one per assistant, plus the platform's own. */
  appIds: string[];
  /**
   * WHICH CONVERSATIONS ARE BOUND TO A SLACK CHANNEL (integrated edition PLAN, Phase 4b step 4), by conversation type: a standing
   * conversation to an existing channel (`channelId`), or each conversation of a type to a new private channel the connector
   * creates (`create`), named `<prefix>-<the subject the platform set at its creation, in a channel name's words>-<its short id>` (`createdChannelName`), fixed at creation. In the workspace `teamId` (the connector's
   * one workspace where it declares one). None declared: nothing is bound, and nothing is mirrored.
   */
  channels?: SlackChannelBinding[];
  /**
   * SIGN IN WITH SLACK, which a link of a Slack account completes through: the chat app's return path
   * (https, no query), registered with the connector's Slack app. The app's OAuth client is the connector's own secret.
   */
  signIn?: { redirectUri: string };
  /**
   * ONE SLACK APP PER ASSISTANT (Phase 4b step 3): each assistant id's app (one of `appIds`), whose own name and avatar its messages
   * post with; and the platform's app, which posts what no assistant authored. A message is never posted with another app's token.
   */
  assistants?: Record<string, string>;
  platformAppId?: string;
}

export interface SlackChannelBinding {
  conversationType: string;
  teamId?: string;
  /** An existing channel (`C...` or `G...`) the one conversation of this type is bound to. */
  channelId?: string;
  /** A new private channel per conversation of this type, named `<prefix>-<the subject the platform set at its creation, in words>-<short id>`. */
  create?: { prefix: string };
}

/** A created channel's name prefix: lowercase letters, digits and hyphens, short enough that a short id fits Slack's limit. */
export const SLACK_CHANNEL_PREFIX = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{2,31}$/;
const CONVERSATION_TYPE_TOKEN = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** A zoom connector's one classification and the Zoom accounts it accepts (integrated edition PLAN, Phase 3). */
export interface ZoomSettings {
  classification: string;
  /** The Zoom accounts (`payload.account_id`) whose events are accepted. */
  accountIds: string[];
  /** The Zoom user who hosts the meetings the connector creates (`sends`), and is declared with it alone: a Zoom user id, never `me`. */
  hostUserId?: string;
  /** Who may join the meetings it creates: the account's authentication option and the domains it admits (`ZoomJoinAuth`). */
  joinAuth?: ZoomJoinAuth;
}

export const SLACK_TEAM_ID = /^[TE][A-Z0-9]{2,20}$/;
export const SLACK_APP_ID = /^A[A-Z0-9]{2,20}$/;
export const ZOOM_ACCOUNT_ID = /^[A-Za-z0-9_-]{6,64}$/;

/** A Twilio account SID. */
export const TWILIO_ACCOUNT_SID = /^AC[0-9a-f]{32}$/;
/** A number in E.164: `+`, a country code and at most fifteen digits. */
export const E164 = /^\+[1-9]\d{6,14}$/;

/** An amazon-connect connector's one instance, contact flow and chat app origin. */
export interface ContactCenterSettings {
  /** `arn:aws:connect:<region>:<account>:instance/<instance id>`. */
  instanceArn: string;
  /** The contact flow every task runs; the flow puts it in the support queue. A flow id, never a queue or a quick connect. */
  contactFlowId: string;
  /** The chat app's origin, which a task's link to the conversation opens (`https://...`). */
  appOrigin: string;
  /**
   * The instance's agent workspace origin (`https://<instance alias>.my.connect.aws`), the one origin besides the chat app's own
   * that may frame the chat app, so an agent works the conversation inside the workspace (`chatAppFrameAncestors`). Absent: the
   * chat app is framed by no one.
   */
  workspaceOrigin?: string;
}

/** An Amazon Connect agent workspace origin: the instance alias under `my.connect.aws`, https, no path. */
export const CONNECT_WORKSPACE_ORIGIN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.my\.connect\.aws$/;

/**
 * THE ORIGINS THAT MAY FRAME THE CHAT APP: each declared amazon-connect connector's agent workspace origin, and nothing else, so
 * the chat app's `frame-ancestors` names exactly the declared instances' workspaces (DESIGN-AMAZON-CONNECT section 7). Empty, the
 * chat app denies every frame.
 */
export function chatAppFrameAncestors(registry: Pick<ConnectorRegistry, 'entries'>): string[] {
  return [...new Set(registry.entries.flatMap((c) => (c.vendor === 'amazon-connect' && c.contactCenter?.workspaceOrigin ? [c.contactCenter.workspaceOrigin] : [])))];
}

/** A Connect instance ARN, and a flow id. */
export const CONNECT_INSTANCE_ARN = /^arn:aws[a-z-]*:connect:[a-z]{2}-[a-z]+-\d:\d{12}:instance\/[0-9a-f-]{36}$/;
export const CONNECT_FLOW_ID = /^[0-9a-f-]{36}$/;

/** What a Lambda needs of one entry, written to `CONNECTORS` at synth. */
export interface RuntimeConnector {
  id: string;
  vendor: 'pagerduty' | 'salesforce' | 'app' | 'amazon-connect' | 'twilio' | 'slack' | 'zoom';
  /** The twilio connector's account, pool and classification. */
  telephony?: TelephonySettings;
  /** The slack connector's classification, workspaces and apps. */
  slack?: SlackSettings;
  /** The zoom connector's classification and accounts. */
  zoom?: ZoomSettings;
  /** The amazon-connect connector's settings. */
  contactCenter?: ContactCenterSettings;
  capabilities: ConnectorCapability[];
  subscribes: string[];
  /** The partner event source its events arrive from; the receiver refuses an event from any other. */
  eventSource?: string;
  classification?: string;
  /** The `Identities` namespace a vendor user id is looked up under: `personIssuer`, else the connector id. */
  namespace: string;
  /** An app connector whose unknown people, in its `personIssuer`, are made known as their first sign-in would make them. */
  createsPeople?: true;
  grants?: { redirectUris: string[]; scopes: string[]; tokenUrl: string; revokeUrl: string; revokeAuth: GrantEndpoints['revokeAuth']; authorizeUrl?: string; authorizeParams?: Record<string, string> };
  /**
   * A person may link their account of it: the declared redirect URI and the scopes, and the redirect a link started from a client
   * surface returns to (`surfaceRedirectUri`). The endpoints are the vendor's (`VENDORS`).
   */
  link?: { redirectUri: string; scopes: string[]; surfaceRedirectUri?: string };
  /** The events it sends and the declared address it sends as. The requests are the vendor's (`outbound`). */
  sends?: { events: string[]; from?: string };
  /** The CloudWatch alarms that page each of the vendor's services, by ARN: what a record is linked to its alarm by. */
  services?: DeclaredService[];
  /** The identity provider that provisions its accounts, which link and unlink from that provider's assignments. */
  provisionedBy?: ProvisionedBy;
}

// ── PARSING AND REFUSAL ─────────────────────────────────────────────────────────────────────────

/**
 * The `connectors` context value as an array: an array (a test's context), its JSON string, or
 * `json64:<base64url JSON>`, which is how `deploy.mjs` forwards a structured value.
 */
export function parseConnectorsContext(raw: unknown): unknown[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (Array.isArray(raw)) return raw;
  let text = String(raw).trim();
  if (text.startsWith('json64:')) text = Buffer.from(text.slice('json64:'.length), 'base64url').toString('utf8');
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`connectors: the value is not JSON: ${text.slice(0, 80)}`);
  }
  if (!Array.isArray(parsed)) throw new Error('connectors: the value is not a list of connector entries');
  return parsed;
}

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.length > 0);

/** What the registry checks an entry against: the issuers and classifications this deployment declares. */
export interface ConnectorContext {
  /** Each registry issuer, by id, with its classifications. */
  issuers: ReadonlyArray<{ id: string; classifications: readonly string[]; accountProvisioning?: unknown; provisionedOnly?: boolean }>;
  isConversational(classification: string): boolean;
  /** The classifications a held classification grants. */
  grantsFor(classification: string): readonly string[];
  /**
   * THE DEPLOYMENT'S OWN PARTITION, ACCOUNT AND REGION, where synth knows them: every declared alarm ARN names all three. Absent: an
   * entry declaring `services` is refused, since no alarm it names could be checked.
   */
  deployment?: { partition: string; account: string; region: string };
}

function redirectUriError(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return 'is not a URL';
  }
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return null;
  return 'is neither https nor a localhost address';
}

/**
 * Why a surface redirect URI is refused, or null: https alone (never localhost: the vendor returns a browser with no AgentEchelon session
 * to a page of the deployment's own), no user, port, query or fragment, and a path that is exactly this connector's return page on the
 * person pages: under their stage (`PERSON_PAGES_STAGE`) on the `execute-api` URL, or at the root of a custom domain mapped to it.
 */
export function surfaceRedirectUriError(uri: unknown, connectorId: string): string | null {
  if (typeof uri !== 'string' || !uri) return 'is not a URL';
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return 'is not a URL';
  }
  const route = VENDOR_RETURN_PATH.replace('{connectorId}', connectorId);
  if (url.protocol !== 'https:') return 'is not https';
  if (url.username || url.password || url.port || /[?#]/.test(uri)) return 'carries a user, a port, a query or a fragment';
  if (url.pathname !== route && url.pathname !== `/${PERSON_PAGES_STAGE}${route}`) return `is not the person pages' return page for this connector (/${PERSON_PAGES_STAGE}${route})`;
  return null;
}

/** Whether the vendor sends an event of this type. */
export function sendsEvent(def: VendorDefinition, type: string): boolean {
  return Array.isArray(def.events) ? def.events.includes(type) : (def.events as { pattern: RegExp }).pattern.test(type);
}

function eventsShape(def: VendorDefinition): string {
  return Array.isArray(def.events) ? def.events.join(', ') : (def.events as { shape: string }).shape;
}

/** The most services one connector declares, and the most alarms one service names (one `DescribeAlarms` read covers them). */
export const MAX_DECLARED_SERVICES = 20;
export const MAX_SERVICE_ALARMS = 10;

/**
 * A CLOUDWATCH ALARM'S NAME, AS THE PLATFORM READS ONE: 1 to 255 characters of this printable set, `:` and `/` among them. CloudWatch
 * itself admits any UTF-8 without ASCII control characters (`PutMetricAlarm`, `AlarmName`). Every reader here reads this one set (the
 * watch record, the router's read and its scope, the incident watch's rule, the receiver's link and the IAM grant), so an alarm is
 * read by all of them or refused as malformed by all of them alike. The set holds no IAM wildcard (`*`, `?`), so a declared alarm's
 * ARN is one exact resource in a grant, and no markup character, so a name said in a conversation's name or a message is said as text.
 */
const ALARM_NAME_CHARS = '[A-Za-z0-9 ._:/#+()-]';
export const CLOUDWATCH_ALARM_NAME = new RegExp(`^${ALARM_NAME_CHARS}{1,255}$`);

/**
 * A CLOUDWATCH METRIC ALARM'S ARN, and nothing else: the partition, region and account of an ARN, then `:alarm:` and a name of the
 * platform's alarm-name set (`CLOUDWATCH_ALARM_NAME`, `:` and `/` included), neither starting nor ending with a space. The name is
 * everything after `:alarm:` (`alarmNameOfArn`), and the partition, region and account sit at their fixed places before it, so they
 * stay anchored whatever the name holds.
 */
export const CLOUDWATCH_ALARM_ARN = new RegExp(`^arn:aws(?:-[a-z]+)*:cloudwatch:[a-z]{2}(?:-[a-z]+)+-\\d:\\d{12}:alarm:(?! )${ALARM_NAME_CHARS}{1,255}(?<! )$`);

/** The partition a region is in, as an ARN names it. */
export function partitionOfRegion(region: string): string {
  return region.startsWith('cn-') ? 'aws-cn' : region.startsWith('us-gov-') ? 'aws-us-gov' : 'aws';
}

/** Why one declared alarm ARN is refused, or null: a full CloudWatch alarm ARN of the deployment's own partition, account and region. */
export function declaredAlarmError(arn: unknown, deployment: NonNullable<ConnectorContext['deployment']>): string | null {
  if (typeof arn !== 'string' || !CLOUDWATCH_ALARM_ARN.test(arn)) return 'is not a CloudWatch alarm ARN (arn:<partition>:cloudwatch:<region>:<account>:alarm:<name>)';
  const [, partition, , region, account] = arn.split(':');
  if (partition !== deployment.partition || account !== deployment.account || region !== deployment.region) {
    return `is not an alarm of this deployment's partition, account and region (${deployment.partition}, ${deployment.account}, ${deployment.region})`;
  }
  return null;
}

/** Every reason an entry's `services` cannot be synthesized. */
function servicesErrors(raw: unknown, at: string, vendor: string, def: VendorDefinition, subscribes: boolean, deployment: ConnectorContext['deployment']): string[] {
  const serviceId = def.serviceId;
  if (!serviceId) return [`${at}: services is read for a vendor whose events name the service a record is raised on; the ${vendor} connector's do not`];
  if (!subscribes) return [`${at}: services needs subscribes: the receiver links a record to its alarm as it records the event`];
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_DECLARED_SERVICES) return [`${at}: services is a list of one to ${MAX_DECLARED_SERVICES} { id, alarms }`];
  if (!deployment) return [`${at}: services names alarms, each checked against the deployment's partition, account and region, which synth does not know: synthesize with the deployment's credentials (CDK_DEFAULT_ACCOUNT, CDK_DEFAULT_REGION)`];
  const errors: string[] = [];
  const ids = new Set<string>();
  raw.forEach((sv: Record<string, unknown>, i) => {
    const where = `${at}: services[${i}]`;
    if (!sv || typeof sv !== 'object' || Array.isArray(sv)) { errors.push(`${where} is not { id, alarms }`); return; }
    if (typeof sv.id !== 'string' || !serviceId.test(sv.id)) errors.push(`${where}.id is not a ${vendor} service id (${serviceId.source})`);
    else if (ids.has(sv.id)) errors.push(`${where}.id "${sv.id}" is declared twice`);
    else ids.add(sv.id);
    if (!Array.isArray(sv.alarms) || !sv.alarms.length || sv.alarms.length > MAX_SERVICE_ALARMS) errors.push(`${where}.alarms is a list of one to ${MAX_SERVICE_ALARMS} alarm ARNs`);
    else {
      sv.alarms.forEach((a: unknown, j: number) => { const why = declaredAlarmError(a, deployment); if (why) errors.push(`${where}.alarms[${j}] ${why}`); });
      if (new Set(sv.alarms).size !== sv.alarms.length) errors.push(`${where}.alarms names an alarm twice`);
    }
    for (const k of Object.keys(sv)) if (!['id', 'alarms'].includes(k)) errors.push(`${where}: "${k}" is not a service field`);
  });
  return errors;
}

/** Every alarm ARN the declared connectors' services name, each once, sorted: the receiver's alarm read reaches these and no other. */
export function declaredServiceAlarms(entries: ReadonlyArray<Pick<ConnectorConfig, 'services'>>): string[] {
  return [...new Set(entries.flatMap((e) => (e.services ?? []).flatMap((sv) => sv.alarms)))].sort();
}

/**
 * THE DECLARED ALARMS A CLASSIFICATION'S CONVERSATIONS READ (ADR-069 decision 13): those of the connectors whose events concern that
 * classification, the one a linked incident's room is opened at. From the same declaration as the receiver's read
 * (`declaredServiceAlarms`), so the router's alarm read and its incident watch reach exactly what the connectors declare.
 */
/**
 * WHICH ALARMS A FUNCTION'S OWN ALARM READ REACHES, as its stack names them in its environment (`ALARM_READ_SCOPE`): this deployment's
 * alarm name prefixes, and the exact ARNs of the alarms its connectors declare for their vendors' services (`declaredServiceAlarmsAt`).
 * The same declaration builds the function's IAM grant, so the code's check (`alarmReadAllowed`, `lambda/src/lib/alarm-ref.ts`) and the
 * grant name one set (tenet D3).
 */
export interface AlarmReadScope { prefixes: readonly string[]; alarms: readonly string[] }

/** The environment variable a function is told its alarm read scope in, as JSON. */
export const ALARM_READ_SCOPE_ENV = 'ALARM_READ_SCOPE';

export function declaredServiceAlarmsAt(entries: ReadonlyArray<Pick<ConnectorConfig, 'services' | 'classification'>>, classification: string): string[] {
  return declaredServiceAlarms(entries.filter((e) => e.classification === classification));
}

/** Every reason one entry cannot be synthesized. */
function entryErrors(raw: unknown, index: number, ctx: ConnectorContext, seen: Set<string>, seenSources: Set<string>, seenApps: Map<string, string>, seenProvisionedApps: Map<string, string> = new Map()): string[] {
  const errors: string[] = [];
  const e = raw as Partial<ConnectorConfig> & Record<string, unknown>;
  const at = `connectors[${index}]${typeof e?.id === 'string' ? ` (${e.id})` : ''}`;
  if (!e || typeof e !== 'object' || Array.isArray(e)) return [`${at}: is not an entry`];

  if (typeof e.id !== 'string' || !ID.test(e.id)) errors.push(`${at}: id is lowercase letters, digits and hyphens, starting with a letter, at most 32`);
  else if (seen.has(e.id)) errors.push(`${at}: the id is declared twice`);
  else seen.add(e.id);
  if (typeof e.id === 'string' && ctx.issuers.some((i) => i.id === e.id)) {
    errors.push(`${at}: the id is also an issuer's id, and the two would share an Identities namespace`);
  }

  if (e.vendor === undefined || e.vendor === '') {
    errors.push(`${at}: declares no vendor; name one of ${Object.keys(VENDORS).join(', ')}`);
    return errors;
  }
  const vendor = String(e.vendor);
  if (NOT_BUILT_VENDORS[vendor]) {
    errors.push(`${at}: vendor "${vendor}" cannot be declared: ${NOT_BUILT_VENDORS[vendor]}`);
    return errors;
  }
  const def = (VENDORS as Record<string, VendorDefinition>)[vendor];
  if (!def) {
    errors.push(`${at}: vendor "${vendor}" is not a connector vendor; the registry builds ${Object.keys(VENDORS).join(', ')}`);
    return errors;
  }

  if (e.capabilities !== undefined) {
    if (!isStringList(e.capabilities) || !e.capabilities.length) errors.push(`${at}: capabilities is a non-empty list`);
    else {
      for (const c of e.capabilities) {
        if (NOT_BUILT_CAPABILITIES[c] && !def.capabilities.includes(c)) errors.push(`${at}: ${NOT_BUILT_CAPABILITIES[c]}`);
        else if (!def.capabilities.includes(c)) errors.push(`${at}: the ${vendor} connector does not implement "${c}"`);
      }
    }
  }
  const caps = isStringList(e.capabilities) ? e.capabilities : [...def.capabilities];

  if (e.subscribes !== undefined && !def.eventSource) {
    errors.push(`${at}: the ${vendor} connector subscribes to no event source; its deliveries arrive on IngressApi`);
  } else if (e.subscribes !== undefined && def.eventSource) {
    if (!isStringList(e.subscribes) || !e.subscribes.length) errors.push(`${at}: subscribes is a non-empty list of ${vendor} event types`);
    else {
      for (const t of e.subscribes) {
        if (!sendsEvent(def, t)) errors.push(`${at}: subscribes names "${t}", which is not a ${vendor} event (${eventsShape(def)})`);
      }
      if (new Set(e.subscribes).size !== e.subscribes.length) errors.push(`${at}: subscribes names an event twice`);
      if (!caps.includes('ingest')) errors.push(`${at}: subscribes needs the ingest capability`);
    }
    if (typeof e.eventSource !== 'string' || !e.eventSource) {
      errors.push(`${at}: subscribes needs eventSource, the ${vendor} partner event source its events arrive through (${def.eventSource?.shape})`);
    } else if (!e.eventSource.startsWith(def.eventSource.prefix)) {
      errors.push(`${at}: eventSource "${e.eventSource}" is not a ${vendor} partner event source; it starts with ${def.eventSource.prefix}`);
    } else if (!def.eventSource.pattern.test(e.eventSource) || e.eventSource.length > 256) {
      errors.push(`${at}: eventSource "${e.eventSource}" is malformed; a ${vendor} partner event source is ${def.eventSource.shape}`);
    } else if (seenSources.has(e.eventSource)) {
      errors.push(`${at}: eventSource "${e.eventSource}" is declared by another connector, and one source feeds one connector`);
    } else {
      seenSources.add(e.eventSource);
    }
    if (typeof e.classification !== 'string' || !e.classification) {
      errors.push(`${at}: subscribes needs a classification, the one the conversations its events concern are at (K4)`);
    } else if (!ctx.isConversational(e.classification)) {
      errors.push(`${at}: classification "${e.classification}" is not a conversational classification this deployment declares`);
    }
  } else {
    if (e.classification !== undefined) errors.push(`${at}: classification is read only for a connector that subscribes to events`);
    if (e.eventSource !== undefined) errors.push(`${at}: eventSource is read only for a connector that subscribes to events`);
  }

  if (e.personIssuer !== undefined) {
    const issuer = ctx.issuers.find((i) => i.id === e.personIssuer);
    if (!issuer) errors.push(`${at}: personIssuer "${String(e.personIssuer)}" is not an issuer the registry declares`);
    else if (typeof e.classification === 'string' && e.classification) {
      // K4 AT SYNTH: an issuer whose classifications cannot reach the classification admits nobody this connector names.
      const reaches = issuer.classifications.some((c) => ctx.grantsFor(c).includes(e.classification as string)
        && ctx.grantsFor(c).every((g) => issuer.classifications.includes(g)));
      if (!reaches) errors.push(`${at}: personIssuer "${issuer.id}" declares classifications that never reach "${e.classification}", so it would admit nobody`);
    }
  }

  if (e.grants !== undefined) {
    const g = e.grants as Partial<NonNullable<ConnectorConfig['grants']>>;
    if (!def.grants) errors.push(`${at}: the ${vendor} connector takes no per-person grant`);
    if (!g || typeof g !== 'object' || !isStringList(g.redirectUris) || !g.redirectUris.length) {
      errors.push(`${at}: grants names its redirectUris, the client addresses a vendor authorization returns to`);
    } else {
      for (const uri of g.redirectUris) {
        const why = redirectUriError(uri);
        if (why) errors.push(`${at}: grants redirect URI "${uri}" ${why}`);
      }
    }
    if (g?.scopes !== undefined && !isStringList(g.scopes)) errors.push(`${at}: grants scopes is a list of scope names`);
    else if (g?.scopes && def.grants?.allowedScopes) {
      for (const scope of g.scopes) if (!def.grants.allowedScopes.includes(scope)) errors.push(`${at}: grants scope "${scope}" is not one a ${vendor} grant may ask for (${def.grants.allowedScopes.join(', ')})`);
    }
    if (!caps.includes('actForPerson')) errors.push(`${at}: grants needs the actForPerson capability`);
  } else if (isStringList(e.capabilities) && e.capabilities.includes('actForPerson')) {
    errors.push(`${at}: actForPerson needs grants, the redirect URIs a person completes the vendor's authorization on`);
  }

  // LINKING A PERSON'S OWN VENDOR ACCOUNT: one declared redirect URI, never a query or a fragment, and a row under the connector's
  // own namespace alone, so a link never writes an issuer's subject.
  if (e.link !== undefined) {
    const l = e.link as Partial<NonNullable<ConnectorConfig['link']>> & Record<string, unknown>;
    if (!def.link) errors.push(`${at}: a person cannot link a ${vendor} account; the ${vendor} connector declares no link`);
    if (!l || typeof l !== 'object' || Array.isArray(l) || typeof l.redirectUri !== 'string' || !l.redirectUri) {
      errors.push(`${at}: link names its redirectUri, the client page the vendor returns the person to`);
    } else {
      const why = redirectUriError(l.redirectUri);
      if (why) errors.push(`${at}: link redirect URI "${l.redirectUri}" ${why}`);
      else if (/[?#]/.test(l.redirectUri)) errors.push(`${at}: link redirect URI "${l.redirectUri}" carries a query or a fragment`);
    }
    if (l && typeof l === 'object' && l.scopes !== undefined && (!isStringList(l.scopes) || !l.scopes.length)) errors.push(`${at}: link scopes is a non-empty list of scope names`);
    // A LINK STARTED FROM A CLIENT SURFACE returns to PersonApi's own return route for THIS connector, over https, and nowhere else.
    if (l && typeof l === 'object' && l.surfaceRedirectUri !== undefined) {
      const why = surfaceRedirectUriError(l.surfaceRedirectUri, typeof e.id === 'string' ? e.id : '');
      if (why) errors.push(`${at}: link surfaceRedirectUri "${String(l.surfaceRedirectUri)}" ${why}`);
    }
    if (l && typeof l === 'object') for (const k of Object.keys(l)) if (!['redirectUri', 'scopes', 'surfaceRedirectUri'].includes(k)) errors.push(`${at}: "link.${k}" is not a link field`);
    if (e.personIssuer !== undefined) errors.push(`${at}: link writes rows under the connector's own id, so it takes no personIssuer, whose sign-in already names the account`);
    if (!caps.includes('resolveParticipant')) errors.push(`${at}: link needs the resolveParticipant capability, which reads the rows it writes`);
  }

  // THE APP'S PRINCIPALS, the only ones its bus admits: IAM roles or users of this account's partition, never a wildcard.
  if (vendor === 'app' && e.subscribes !== undefined) {
    const principals = typeof e.appPrincipal === 'string' ? [e.appPrincipal] : e.appPrincipal;
    if (!Array.isArray(principals) || !principals.length || principals.length > MAX_APP_PRINCIPALS
      || principals.some((p) => typeof p !== 'string' || !/^arn:aws[a-z-]*:iam::\d{12}:(role|user)\/[A-Za-z0-9+=,.@_/-]{1,512}$/.test(p))) {
      errors.push(`${at}: an app connector that subscribes names appPrincipal, the IAM role or user ARN (or up to ${MAX_APP_PRINCIPALS} of them) of the application that puts its events`);
    } else if (new Set(principals).size !== principals.length) errors.push(`${at}: appPrincipal names a principal twice`);
  } else if (e.appPrincipal !== undefined) {
    errors.push(`${at}: appPrincipal is read only for an app connector that subscribes to events`);
  }
  // AN APP MAKES ITS OWN PEOPLE KNOWN only in an issuer that mints at first sign-in: a provisioned-only issuer's subject reaches only
  // the person somebody pre-assigned, and a connector with no personIssuer names people nobody signs in as.
  if (e.createsPeople !== undefined) {
    if (vendor !== 'app' || e.subscribes === undefined) errors.push(`${at}: createsPeople is read only for an app connector that subscribes to events`);
    else if (e.createsPeople !== true && e.createsPeople !== false) errors.push(`${at}: createsPeople is true or false`);
    else if (e.createsPeople && typeof e.personIssuer !== 'string') errors.push(`${at}: createsPeople needs a personIssuer, the issuer its people sign in through`);
    else if (e.createsPeople && ctx.issuers.find((i) => i.id === e.personIssuer)?.provisionedOnly) {
      errors.push(`${at}: createsPeople needs a personIssuer that mints at first sign-in; "${String(e.personIssuer)}" is provisioned-only`);
    }
  }

  // ONE ACCOUNT, ONE POOL, ONE CLASSIFICATION: what the ingress verifies against and what a route or leg is claimed under.
  if (vendor === 'twilio') {
    const t = e.telephony as Partial<TelephonySettings> | undefined;
    if (!t || typeof t !== 'object') errors.push(`${at}: a twilio connector declares telephony: its accountSid, numbers and classification`);
    else {
      if (typeof t.accountSid !== 'string' || !TWILIO_ACCOUNT_SID.test(t.accountSid)) errors.push(`${at}: telephony.accountSid is a Twilio account SID (AC and 32 hex digits)`);
      if (!isStringList(t.numbers) || !t.numbers.length) errors.push(`${at}: telephony.numbers is a non-empty list of the deployment's own numbers`);
      else {
        for (const n of t.numbers) if (!E164.test(n)) errors.push(`${at}: telephony.numbers names "${n}", which is not an E.164 number`);
        if (new Set(t.numbers).size !== t.numbers.length) errors.push(`${at}: telephony.numbers names a number twice`);
      }
      if (typeof t.classification !== 'string' || !ctx.isConversational(t.classification)) {
        errors.push(`${at}: telephony.classification is a conversational classification this deployment declares`);
      }
      if (t.limits !== undefined) {
        if (!t.limits || typeof t.limits !== 'object') errors.push(`${at}: telephony.limits declares callMinutesPerHour, concurrentCalls, holdMinutes and textsPerHour`);
        else {
          for (const [k, v] of Object.entries(t.limits)) {
            if (!['callMinutesPerHour', 'concurrentCalls', 'holdMinutes', 'textsPerHour'].includes(k)) errors.push(`${at}: telephony.limits.${k} is not a call limit`);
            else if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) errors.push(`${at}: telephony.limits.${k} is a positive whole number`);
            else if (k === 'holdMinutes' && v > 60) errors.push(`${at}: telephony.limits.holdMinutes is at most 60 (MAX_HOLD_MINUTES)`);
          }
        }
      }
      if (t.verificationNumber !== undefined) {
        if (typeof t.verificationNumber !== 'string' || !E164.test(t.verificationNumber)) errors.push(`${at}: telephony.verificationNumber is an E.164 number`);
        else if (isStringList(t.numbers) && t.numbers.includes(t.verificationNumber)) {
          errors.push(`${at}: telephony.verificationNumber is also in telephony.numbers; a code is never placed from a conversation's number`);
        }
      }
      for (const k of Object.keys(t)) if (!['accountSid', 'numbers', 'classification', 'limits', 'verificationNumber'].includes(k)) errors.push(`${at}: telephony.${k} is not a telephony setting`);
    }
    if (e.personIssuer !== undefined) errors.push(`${at}: a twilio connector names no person, so it takes no personIssuer`);
  } else if (e.telephony !== undefined) {
    errors.push(`${at}: telephony is read only for a twilio connector`);
  }

  // A WORKSPACE PEOPLE WORK IN: one classification, its workspaces and its apps, each app in this connector alone (C8, D12).
  if (vendor === 'slack') {
    const sl = e.slack as Partial<SlackSettings> | undefined;
    if (!sl || typeof sl !== 'object' || Array.isArray(sl)) errors.push(`${at}: a slack connector declares slack: its classification, teamIds and appIds`);
    else {
      if (typeof sl.classification !== 'string' || !ctx.isConversational(sl.classification)) {
        errors.push(`${at}: slack.classification is the one conversational classification this deployment declares that the connector serves`);
      }
      if (!isStringList(sl.teamIds) || !sl.teamIds.length) errors.push(`${at}: slack.teamIds is a non-empty list of workspace ids`);
      else for (const t of sl.teamIds) if (!SLACK_TEAM_ID.test(t)) errors.push(`${at}: slack.teamIds names "${t}", which is not a Slack workspace id`);
      if (!isStringList(sl.appIds) || !sl.appIds.length) errors.push(`${at}: slack.appIds is a non-empty list of Slack app ids`);
      else {
        for (const a of sl.appIds) {
          if (!SLACK_APP_ID.test(a)) errors.push(`${at}: slack.appIds names "${a}", which is not a Slack app id`);
          // ONE APP, ONE CONNECTOR, ONE CLASSIFICATION: an app's signing secret in two classifications' vends forges for both.
          const other = seenApps.get(a);
          if (other !== undefined && other !== String(e.id)) errors.push(`${at}: slack app "${a}" is declared by connector "${other}" too, and an app serves one classification (C8)`);
          else seenApps.set(a, String(e.id));
        }
        if (new Set(sl.appIds).size !== sl.appIds.length) errors.push(`${at}: slack.appIds names an app twice`);
      }
      if (sl.signIn !== undefined) {
        const r = (sl.signIn as { redirectUri?: unknown })?.redirectUri;
        if (typeof r !== 'string' || !/^https:\/\/[^\s?#]+$/.test(r) || Object.keys(sl.signIn).some((k) => k !== 'redirectUri')) errors.push(`${at}: slack.signIn is { redirectUri }, https with no query`);
      }
      const apps = isStringList(sl.appIds) ? sl.appIds : [];
      if (sl.assistants !== undefined) {
        if (!sl.assistants || typeof sl.assistants !== 'object' || Array.isArray(sl.assistants)) errors.push(`${at}: slack.assistants maps assistant ids to their apps`);
        else for (const [assistant, app] of Object.entries(sl.assistants)) {
          if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(assistant)) errors.push(`${at}: slack.assistants names "${assistant}", which is not an assistant id`);
          if (!apps.includes(String(app))) errors.push(`${at}: slack.assistants gives "${assistant}" an app the connector does not declare in appIds`);
        }
      }
      if (sl.platformAppId !== undefined && !apps.includes(String(sl.platformAppId))) errors.push(`${at}: slack.platformAppId is one of slack.appIds`);
      // EVERY APP OF SEVERAL IS AN ASSISTANT'S OR THE PLATFORM'S: the mirror keeps those apps in a bound channel and the sender refuses
      // to remove any declared app, so an app that is neither would be an outsider the mirror cannot remove, and the channel would
      // stop mirroring.
      if (apps.length > 1) {
        const mapped = new Set([...(sl.assistants && typeof sl.assistants === 'object' ? Object.values(sl.assistants).map(String) : []), ...(sl.platformAppId !== undefined ? [String(sl.platformAppId)] : [])]);
        for (const a of apps) if (!mapped.has(a)) errors.push(`${at}: slack app "${a}" is neither an assistant's (slack.assistants) nor the platform's (slack.platformAppId); each of several apps is one or the other`);
      }
      for (const k of Object.keys(sl)) if (!['classification', 'teamIds', 'appIds', 'channels', 'signIn', 'assistants', 'platformAppId'].includes(k)) errors.push(`${at}: slack.${k} is not a slack setting; a connector serves one classification`);
      if (sl.channels !== undefined) {
        if (!Array.isArray(sl.channels)) errors.push(`${at}: slack.channels is a list of bindings`);
        else {
          const types = new Set<string>();
          for (const [i, b] of sl.channels.entries()) {
            const w = `${at}: slack.channels[${i}]`;
            if (!b || typeof b !== 'object') { errors.push(`${w} is a binding`); continue; }
            for (const k of Object.keys(b)) if (!['conversationType', 'teamId', 'channelId', 'create'].includes(k)) errors.push(`${w}.${k} is not a binding setting`);
            if (typeof b.conversationType !== 'string' || !CONVERSATION_TYPE_TOKEN.test(b.conversationType)) errors.push(`${w}.conversationType is a conversation type`);
            else if (types.has(b.conversationType)) errors.push(`${w}: conversation type "${b.conversationType}" is bound twice`);
            else {
              types.add(b.conversationType);
              // A TYPE THAT DECLARES ITS CLASSIFICATIONS IS BOUND ONLY BY A CONNECTOR OF ONE OF THEM: the mirror binds a conversation only at
              // its connector's classification, so any other binding of it would bind nothing (read lazily: the types read this module).
              const declared = ((require('./conversation-types') as typeof import('./conversation-types')).CONVERSATION_TYPES as Record<string, { classifications?: readonly string[] } | undefined>)[b.conversationType];
              if (declared?.classifications && !declared.classifications.includes(String(sl.classification))) {
                errors.push(`${w}: conversation type "${b.conversationType}" is not of classification "${String(sl.classification)}", so no conversation of it binds to this connector`);
              }
            }
            const teams = isStringList(sl.teamIds) ? sl.teamIds : [];
            if (b.teamId === undefined ? teams.length !== 1 : !teams.includes(b.teamId)) errors.push(`${w}.teamId is one of slack.teamIds, and is named where the connector declares more than one`);
            if ((b.channelId === undefined) === (b.create === undefined)) errors.push(`${w} names an existing channelId or a create, not both`);
            if (b.channelId !== undefined && !SLACK_CHANNEL_ID.test(String(b.channelId))) errors.push(`${w}.channelId is a Slack channel id`);
            if (b.create !== undefined && (typeof b.create !== 'object' || !SLACK_CHANNEL_PREFIX.test(String((b.create as { prefix?: unknown }).prefix)) || Object.keys(b.create).some((k) => k !== 'prefix'))) {
              errors.push(`${w}.create is { prefix }, lowercase letters, digits and hyphens: a channel's name comes from declared fields alone`);
            }
          }
        }
      }
    }
    if (e.personIssuer !== undefined) errors.push(`${at}: a slack connector names its people under its own id, so it takes no personIssuer`);
  } else if (e.slack !== undefined) {
    errors.push(`${at}: slack is read only for a slack connector`);
  }

  // MEETINGS ON ZOOM: one classification and the accounts whose events are accepted.
  if (vendor === 'zoom') {
    const z = e.zoom as Partial<ZoomSettings> | undefined;
    if (!z || typeof z !== 'object' || Array.isArray(z)) errors.push(`${at}: a zoom connector declares zoom: its classification and accountIds`);
    else {
      if (typeof z.classification !== 'string' || !ctx.isConversational(z.classification)) {
        errors.push(`${at}: zoom.classification is the one conversational classification this deployment declares that the connector serves`);
      }
      if (!isStringList(z.accountIds) || !z.accountIds.length) errors.push(`${at}: zoom.accountIds is a non-empty list of Zoom account ids`);
      else {
        for (const a of z.accountIds) {
          if (!ZOOM_ACCOUNT_ID.test(a)) errors.push(`${at}: zoom.accountIds names "${a}", which is not a Zoom account id`);
          // ONE ACCOUNT, ONE CONNECTOR: an event names one account, so only one connector, of one classification, accepts it, even
          // where one Zoom app's webhook secret were stored under two connectors.
          const other = seenApps.get(`zoom:${a}`);
          if (other !== undefined && other !== String(e.id)) errors.push(`${at}: zoom account "${a}" is declared by connector "${other}" too, and an account's events reach one connector (C8)`);
          else seenApps.set(`zoom:${a}`, String(e.id));
        }
      }
      // A MEETING'S HOST, declared exactly where the connector creates meetings.
      if (e.sends !== undefined && (typeof z.hostUserId !== 'string' || !ZOOM_USER_ID.test(z.hostUserId))) errors.push(`${at}: a zoom connector that sends names zoom.hostUserId, the Zoom user id that hosts the meetings it creates`);
      if (e.sends === undefined && z.hostUserId !== undefined) errors.push(`${at}: zoom.hostUserId is read only for a zoom connector that sends`);
      if (z.joinAuth !== undefined && (e.sends === undefined || !isZoomJoinAuth(z.joinAuth))) errors.push(`${at}: zoom.joinAuth is { optionId, domains } (an authentication option id and one to ten domain names), for a zoom connector that sends`);
      for (const k of Object.keys(z)) if (!['classification', 'accountIds', 'hostUserId', 'joinAuth'].includes(k)) errors.push(`${at}: zoom.${k} is not a zoom setting`);
    }
    if (e.personIssuer !== undefined) errors.push(`${at}: a zoom connector names its people under its own id, so it takes no personIssuer`);
  } else if (e.zoom !== undefined) {
    errors.push(`${at}: zoom is read only for a zoom connector`);
  }

  // ONE INSTANCE, ONE FLOW: what the task grant and the rule are scoped to, so neither names another.
  if (vendor === 'amazon-connect') {
    const cc = e.contactCenter as Partial<ContactCenterSettings> | undefined;
    if (!cc || typeof cc !== 'object') errors.push(`${at}: an amazon-connect connector declares contactCenter: its instanceArn, contactFlowId and appOrigin`);
    else {
      if (typeof cc.instanceArn !== 'string' || !CONNECT_INSTANCE_ARN.test(cc.instanceArn)) errors.push(`${at}: contactCenter.instanceArn is a Connect instance ARN`);
      if (typeof cc.contactFlowId !== 'string' || !CONNECT_FLOW_ID.test(cc.contactFlowId)) errors.push(`${at}: contactCenter.contactFlowId is the id of the contact flow every task runs`);
      if (typeof cc.appOrigin !== 'string' || !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(cc.appOrigin)) errors.push(`${at}: contactCenter.appOrigin is the chat app's https origin, with no path`);
      if (cc.workspaceOrigin !== undefined && (typeof cc.workspaceOrigin !== 'string' || !CONNECT_WORKSPACE_ORIGIN.test(cc.workspaceOrigin))) {
        errors.push(`${at}: contactCenter.workspaceOrigin is the instance's agent workspace origin, https://<instance alias>.my.connect.aws`);
      }
      for (const k of Object.keys(cc)) if (!['instanceArn', 'contactFlowId', 'appOrigin', 'workspaceOrigin'].includes(k)) errors.push(`${at}: contactCenter.${k} is not a contact-center setting`);
    }
    if (e.subscribes !== undefined && typeof e.personIssuer !== 'string') {
      errors.push(`${at}: an amazon-connect connector that subscribes names personIssuer, the issuer its agents are provisioned under by their Connect user id`);
    }
  } else if (e.contactCenter !== undefined) {
    errors.push(`${at}: contactCenter is read only for an amazon-connect connector`);
  }

  if (e.loginUrl !== undefined) {
    if (vendor !== 'salesforce') errors.push(`${at}: loginUrl is read only for a salesforce connector`);
    else if (typeof e.loginUrl !== 'string' || !/^https:\/\/[a-z0-9.-]+$/i.test(e.loginUrl)) errors.push(`${at}: loginUrl is an https origin with no path`);
  }

  // THE EVENTS IT SENDS: each one its vendor declares, typed and never free text; the address the vendor requires, declared here; and
  // a receiver beside it, whose record holds each send and recognizes its echo.
  if (e.sends !== undefined) {
    const sd = e.sends as Partial<NonNullable<ConnectorConfig['sends']>> & Record<string, unknown>;
    const outbound = def.outbound;
    if (!outbound) errors.push(`${at}: the ${vendor} connector sends nothing; its vendor declares no outbound event`);
    else errors.push(...outboundDeclarationErrors(vendor, outbound).map((m) => `${at}: ${m}`));
    if (!sd || typeof sd !== 'object' || Array.isArray(sd) || !isStringList(sd.events) || !sd.events.length) errors.push(`${at}: sends names its events, a non-empty list`);
    else {
      for (const ev of sd.events) if (outbound && !outbound.events[ev]) errors.push(`${at}: sends names "${ev}", which is not a ${vendor} outbound event (${Object.keys(outbound.events).join(', ')})`);
      if (new Set(sd.events).size !== sd.events.length) errors.push(`${at}: sends names an event twice`);
    }
    if (outbound?.from === 'required' && (typeof sd?.from !== 'string' || !OUTBOUND_FROM.test(sd.from))) errors.push(`${at}: sends.from is the address the ${vendor} API requires every write to act as`);
    if (outbound?.from === 'none' && sd?.from !== undefined) errors.push(`${at}: sends.from is read only for a vendor that requires it`);
    if (sd && typeof sd === 'object' && !Array.isArray(sd)) for (const k of Object.keys(sd)) if (!['events', 'from'].includes(k)) errors.push(`${at}: "sends.${k}" is not a sends field`);
    // EACH SEND IS RECORDED BESIDE A RECEIVER'S RECORD: a vendor with an event source receives its own echoes there; one whose
    // deliveries arrive on IngressApi (zoom) needs a receiver in the deployment (`connectorErrors`).
    if (e.subscribes === undefined && def.eventSource) errors.push(`${at}: sends needs subscribes: each send is recorded beside the receiver's record, where its echo is recognized`);
  }

  // PROVISIONED BY AN IDENTITY PROVIDER: a declared issuer's provisioning, one app per connector, the vendor's own rows.
  errors.push(...provisionedByErrors(e, at, ctx.issuers, seenProvisionedApps));

  // THE ALARMS THAT PAGE EACH SERVICE (ADR-069 decision 13): each service of the vendor's id shape, each alarm a full ARN of this
  // deployment's own partition, account and region.
  if (e.services !== undefined) errors.push(...servicesErrors(e.services, at, vendor, def, e.subscribes !== undefined, ctx.deployment));

  const known = new Set(['id', 'vendor', 'capabilities', 'subscribes', 'eventSource', 'classification', 'personIssuer', 'grants', 'link', 'loginUrl', 'appPrincipal', 'createsPeople', 'contactCenter', 'telephony', 'slack', 'zoom', 'sends', 'provisionedBy', 'services']);
  for (const k of Object.keys(e)) if (!known.has(k)) errors.push(`${at}: "${k}" is not a connector field`);
  return errors;
}

/**
 * Every reason the declared connectors and the capability list cannot be synthesized together. A
 * connector entry without the `connectors` capability is refused, and so is the capability with none.
 */
export function connectorErrors(raw: unknown[] | undefined, ctx: ConnectorContext, capabilities: readonly string[]): string[] {
  const declared = capabilities.includes('connectors');
  const list = raw ?? [];
  if (!declared) return list.length ? ['connectors are declared, and the connectors capability is not: add "connectors" to capabilities'] : [];
  if (!list.length) return ['the connectors capability is declared with no connector: declare at least one entry in connectors'];
  const seen = new Set<string>();
  const seenSources = new Set<string>();
  const seenApps = new Map<string, string>();
  const seenProvisionedApps = new Map<string, string>();
  const errors = list.flatMap((e, i) => entryErrors(e, i, ctx, seen, seenSources, seenApps, seenProvisionedApps));
  // A SENDER'S RECORDS LIVE IN THE RECEIVER'S TABLE, so a connector that sends without subscribing needs a receiver in the deployment.
  const entries = list.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object');
  if (entries.some((e) => e.sends !== undefined && e.subscribes === undefined) && !entries.some((e) => Array.isArray(e.subscribes) && e.subscribes.length)) {
    errors.push('a connector that sends and subscribes to nothing records its sends in a receiver\'s table: declare a connector that subscribes to events');
  }
  return errors;
}

/** The one classification a connector serves: its declared one, or its vendor settings' (a zoom or slack entry's). */
export function connectorClassificationOf(c: Pick<ConnectorConfig, 'classification' | 'zoom' | 'slack'>): string | undefined {
  return c.classification ?? c.zoom?.classification ?? c.slack?.classification;
}

export interface ConnectorRegistry {
  readonly entries: readonly ConnectorConfig[];
  byId(id: string): ConnectorConfig | undefined;
  /** The connectors that receive vendor events, each a rule on its partner event bus. Empty: no receiver. */
  subscribing(): ConnectorConfig[];
  /** The connectors that hold per-person grants. Empty: no grants table. */
  withGrants(): ConnectorConfig[];
  /** The connectors that send outbound events, each with a sender of its own. Empty: no sender. */
  sending(): ConnectorConfig[];
  /** The runtime form, for `CONNECTORS`. Every function that serves a connector reads it, so it carries what they serve with. */
  runtime(): RuntimeConnector[];
  /**
   * The connectors an identity provider provisions, in the runtime form with their `provisionedBy`: the account linker's alone.
   * The linker is the one reader of a connector's provisioning, so its declaration rides only in the linker's own environment and
   * leaves room in every other function's `CONNECTORS` under Lambda's 4 KB environment limit.
   */
  provisioned(): RuntimeConnector[];
}

/** Parse and validate the declared connectors, or throw naming every reason they cannot be synthesized. */
export function connectorRegistry(raw: unknown, ctx: ConnectorContext, capabilities: readonly string[]): ConnectorRegistry {
  const list = parseConnectorsContext(raw);
  const errors = connectorErrors(list, ctx, capabilities);
  if (errors.length) throw new Error(`connectors cannot be synthesized:\n  ${errors.join('\n  ')}`);
  const entries = (list ?? []) as ConnectorConfig[];
  const byId = new Map(entries.map((e) => [e.id, e]));
  return {
    entries,
    byId: (id) => byId.get(id),
    subscribing: () => entries.filter((e) => e.subscribes?.length),
    withGrants: () => entries.filter((e) => e.grants),
    sending: () => entries.filter((e) => e.sends?.events.length),
    runtime: () => entries.map(runtimeConnector),
    provisioned: () => entries.filter((e) => e.provisionedBy).map((e) => ({ ...runtimeConnector(e), provisionedBy: { ...e.provisionedBy! } })),
  };
}

/**
 * THE EVENT PATTERN of a subscribing connector's rule: its declared source, and exactly the event types it
 * subscribes to, where its vendor puts the type. The stack builds the rule from this, and the live
 * deny-test compares the deployed rule against it, so the two cannot describe different patterns.
 */
export function connectorEventPattern(c: Pick<ConnectorConfig, 'vendor' | 'subscribes' | 'eventSource' | 'contactCenter'>): {
  source: string[];
  'detail-type': string[];
  detail?: { event: string[] } | { eventType: string[]; instanceArn: string[] };
} {
  const def = (VENDORS as Record<string, VendorDefinition>)[String(c.vendor)];
  if (!def || !c.eventSource || !c.subscribes?.length) throw new Error('an event pattern needs a built vendor, an eventSource and subscribes');
  const types = [...c.subscribes].sort();
  if (!def.eventSource) throw new Error(`the ${String(c.vendor)} connector has no event source`);
  if (def.eventSource.typeAt === 'detail.eventType') {
    // ONE INSTANCE: the account's default bus carries every Connect instance's events, so the rule names the declared one.
    if (!c.contactCenter?.instanceArn) throw new Error("an amazon-connect event pattern needs the connector's instance");
    return { source: [c.eventSource], 'detail-type': [...(def.eventSource.detailTypes ?? [])], detail: { eventType: types, instanceArn: [c.contactCenter.instanceArn] } };
  }
  return def.eventSource.typeAt === 'detail-type'
    ? { source: [c.eventSource], 'detail-type': types }
    : { source: [c.eventSource], 'detail-type': [def.eventSource.detailType as string], detail: { event: types } };
}

function runtimeConnector(e: ConnectorConfig): RuntimeConnector {
  const def = VENDORS[e.vendor as 'pagerduty' | 'salesforce'];
  const base = (e.loginUrl || def.grants?.defaultLoginUrl || '').replace(/\/$/, '');
  return {
    id: e.id,
    vendor: def.vendor as RuntimeConnector['vendor'],
    ...(e.contactCenter ? { contactCenter: { ...e.contactCenter } } : {}),
    ...(e.telephony ? { telephony: { ...e.telephony, numbers: [...e.telephony.numbers] } } : {}),
    ...(e.slack ? { slack: {
      classification: e.slack.classification, teamIds: [...e.slack.teamIds], appIds: [...e.slack.appIds],
      ...(e.slack.channels?.length ? { channels: e.slack.channels.map((b) => ({ ...b, teamId: b.teamId ?? e.slack!.teamIds[0] })) } : {}),
      ...(e.slack.signIn ? { signIn: { redirectUri: e.slack.signIn.redirectUri } } : {}),
      ...(e.slack.assistants ? { assistants: { ...e.slack.assistants } } : {}),
      ...(e.slack.platformAppId ? { platformAppId: e.slack.platformAppId } : {}),
    } } : {}),
    ...(e.zoom ? { zoom: {
      classification: e.zoom.classification, accountIds: [...e.zoom.accountIds], ...(e.zoom.hostUserId ? { hostUserId: e.zoom.hostUserId } : {}),
      ...(e.zoom.joinAuth ? { joinAuth: { optionId: e.zoom.joinAuth.optionId, domains: [...e.zoom.joinAuth.domains] } } : {}),
    } } : {}),
    capabilities: [...(e.capabilities ?? def.capabilities)],
    subscribes: [...(e.subscribes ?? [])],
    ...(e.eventSource ? { eventSource: e.eventSource } : {}),
    ...(e.classification ? { classification: e.classification } : {}),
    namespace: e.personIssuer || e.id,
    ...(e.createsPeople === true ? { createsPeople: true as const } : {}),
    ...(e.grants && def.grants ? {
      grants: {
        redirectUris: [...e.grants.redirectUris],
        scopes: [...(e.grants.scopes ?? def.grants.defaultScopes ?? [])],
        tokenUrl: def.grants.tokenUrl.replace('{base}', base),
        revokeUrl: def.grants.revokeUrl.replace('{base}', base),
        revokeAuth: def.grants.revokeAuth,
        ...(def.grants.authorizeUrl ? { authorizeUrl: def.grants.authorizeUrl.replace('{base}', base), authorizeParams: { ...(def.grants.authorizeParams ?? {}) } } : {}),
      },
    } : {}),
    ...(e.link && def.link ? { link: { redirectUri: e.link.redirectUri, scopes: [...(e.link.scopes ?? def.link.scopes)], ...(e.link.surfaceRedirectUri ? { surfaceRedirectUri: e.link.surfaceRedirectUri } : {}) } } : {}),
    ...(e.sends && def.outbound ? { sends: { events: [...e.sends.events], ...(e.sends.from ? { from: e.sends.from } : {}) } } : {}),
    ...(e.services?.length && def.serviceId ? { services: e.services.map((sv) => ({ id: sv.id, alarms: [...sv.alarms] })) } : {}),
  };
}

/** The runtime form of the registry, from a function's `CONNECTORS`. An unreadable value is no connector (fail closed). */
export function runtimeConnectors(raw: string | undefined): RuntimeConnector[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? (list as RuntimeConnector[]).filter((c) => c && typeof c.id === 'string' && c.vendor in VENDORS) : [];
  } catch {
    return [];
  }
}

/**
 * The Secrets Manager names a connector's secrets carry, under the instance's resource prefix: its OAuth client secret, and a
 * twilio connector's auth token (SPEC-TELEPHONY FR12). The operator stores each; no stack creates or deletes one.
 */
export function connectorSecretNames(resourcePrefix: string, connectorId: string): {
  oauthClient: string; twilioAuthToken: string; serviceSecret: string; slackSigningSecret: string; zoomWebhookSecret: string; slackBotToken: string;
} {
  return {
    // A SLACK APP'S BOT TOKEN (one, or one per declared workspace), read by the connector's surface sender alone (Phase 4a).
    slackBotToken: `${resourcePrefix}/connector/${connectorId}/bot-token`,
    // A SLACK APP'S SIGNING SECRET, read by the person vend alone (Phase 4a); the ingress is granted no read of it.
    slackSigningSecret: `${resourcePrefix}/connector/${connectorId}/signing-secret`,
    // A ZOOM APP'S WEBHOOK SECRET TOKEN, read by the connector's Zoom ingress function alone.
    zoomWebhookSecret: `${resourcePrefix}/connector/${connectorId}/webhook-secret`,
    oauthClient: `${resourcePrefix}/connector/${connectorId}/oauth-client`,
    twilioAuthToken: `${resourcePrefix}/connector/${connectorId}/twilio-auth-token`,
    // THE CONNECTOR'S OWN SERVICE CREDENTIAL for its outbound events (a PagerDuty REST API key), read by its sender alone.
    serviceSecret: `${resourcePrefix}/connector/${connectorId}/service-secret`,
  };
}

/**
 * A SENDING CONNECTOR'S SENDER (`connector-sender.ts`, ADR-069 decision 6): the one function that holds the connector's service
 * secret. Only the router of the connector's classification is granted `lambda:InvokeFunction` on this name. A fixed name, so the
 * classification's stack grants it with no reference to the Connectors stack.
 */
export function connectorSenderFunctionName(resourcePrefix: string, connectorId: string): string {
  const name = `${resourcePrefix}-connector-sender-${connectorId}`;
  if (name.length > 64 || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`connectors: the sender name "${name}" is not a valid function name; shorten the connector id`);
  return name;
}
/**
 * A TWILIO CONNECTOR'S SENDER (`twilio-sender.ts`): the one function, beside the connector's ingress, that holds its auth token.
 * Every other function that texts, calls, hangs up or mutes on the connector's account is granted `lambda:InvokeFunction` on this
 * name alone (`twilioSenderArn`) and holds no token. A fixed name, so a stack that grants it needs no reference to the stack that
 * builds it.
 */
export function twilioSenderFunctionName(resourcePrefix: string, connectorId: string): string {
  const name = `${resourcePrefix}-twilio-sender-${connectorId}`;
  if (name.length > 64 || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`connectors: the sender name "${name}" is not a valid function name; shorten the connector id`);
  return name;
}

/** The sender's ARN, in a stack's own account and region. */
export function twilioSenderArn(stack: { region: string; account: string }, resourcePrefix: string, connectorId: string): string {
  return `arn:aws:lambda:${stack.region}:${stack.account}:function:${twilioSenderFunctionName(resourcePrefix, connectorId)}`;
}

/**
 * THE PERSON VEND'S GRANT RECORD, one table per classification (`personVend`, `connectors-stack.ts`), by a fixed name so archival
 * reads it (`connector-grant-read.ts`) with no reference to the stack that builds it.
 */
export const personGrantsTablePrefix = (resourcePrefix: string): string => `${resourcePrefix}-person-grants-`;

/**
 * THE VENDORS WHOSE ACCOUNTS ARE LINKED BY A LINK TOKEN their own signed interaction mints (integrated edition PLAN, Phase 4a item 3),
 * rather than by the vendor's OAuth (`link`). Their person vend mints the token; the link routes spend it.
 */
export const TOKEN_LINK_VENDORS: ReadonlyArray<RuntimeConnector['vendor']> = ['slack'];

/**
 * A CLASSIFICATION'S CARD-PRESS ROLE (integrated edition PLAN, Phase 4a item 2): a per-press session its person vend alone may
 * assume, tagged with the person and the conversation, which may call the surface press route for that person and that
 * conversation alone (`SURFACE_PRESS_PATH`). A fixed name, so the route's handler recognizes it by name.
 */
export const connectorTaskRoleName = (resourcePrefix: string, classification: string): string => `${resourcePrefix}-connector-task-${classification}`;

/** The surface press route on `PersonApi`, IAM-authorized: its path names the classification, the person and the conversation. */
export const SURFACE_PRESS_PATH = '/surface/{classification}/people/{personId}/conversations/{conversationId}/press';

/** A client surface connector's sender, one per connector, the one holder of its bot token, by a fixed name. */
export function surfaceSenderFunctionName(resourcePrefix: string, connectorId: string): string {
  const name = `${resourcePrefix}-surface-sender-${connectorId}`;
  if (name.length > 64 || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`connectors: the surface sender name "${name}" is not a valid function name; shorten the connector id`);
  return name;
}

/** A client surface connector's durable delete queue, by a fixed name, which the notification bridge alone sends to. */
export const surfaceDeletesQueueName = (resourcePrefix: string, connectorId: string): string => `${resourcePrefix}-surface-deletes-${connectorId}`;

/**
 * The surface mirror's retry queue, by a fixed name: a mirrored message the surface rate-limited waits here for the delay it asked for, and
 * the notification bridge, its one producer and its one consumer, mirrors it again.
 */
export const surfaceMirrorRetryQueueName = (resourcePrefix: string): string => `${resourcePrefix}-surface-mirror-retry`;
/**
 * The surface mirror's retry queue for a TARGETED message, whose body carries the message's words (the service admin cannot read a
 * targeted message again): encrypted under a key only the notification bridge's role may use, and kept for two hours alone.
 */
export const surfaceMirrorTargetedRetryQueueName = (resourcePrefix: string): string => `${resourcePrefix}-surface-mirror-targeted-retry`;

/** The notification bridge's role, by a fixed name: the one producer a surface connector's delete queue admits. */
export const notificationBridgeRoleName = (resourcePrefix: string): string => `${resourcePrefix}-notification-bridge`;

/** The table a minted link token waits in, by a fixed name, so the vend that mints and the link routes that spend reach it by name. */
export const surfaceLinkTableName = (resourcePrefix: string): string => `${resourcePrefix}-surface-link-tokens`;

// ── A VENDOR ACCOUNT LINKED FROM A CLIENT SURFACE'S APP HOME (integrated edition PLAN, Phase 4b step 1) ─────────────────────────

/** The key family of a vendor link offer in the link token table: minted by the person vend, started and spent by the link routes. */
export const VENDOR_OFFER_PREFIX = 'vendor-offer#';
/** The key family of a pending vendor link in the same table: written by the vendor's return, taken once by the confirm route. */
export const VENDOR_PENDING_PREFIX = 'vendor-pending#';
/**
 * The stage of the person pages (`PersonPagesApi`, `lib/constructs/person-pages-api.ts`), the first segment of every page's path on its
 * `execute-api` URL. A custom domain mapped to the stage serves the same pages with no segment.
 */
export const PERSON_PAGES_STAGE = 'pages';
/** The person pages' base URL: an https origin, then their stage on the `execute-api` URL, or nothing on a custom domain mapped to it. */
export const PERSON_PAGES_BASE = new RegExp(`^https://[^\\s/?#@]+(?:/${PERSON_PAGES_STAGE})?$`);
/** The start page (`PersonPagesApi`), unauthenticated: the offer's opaque token in its `offer` query, and nothing else. */
export const VENDOR_OFFER_PATH = '/connectors/{connectorId}/link/offer';
/** The return page (`PersonPagesApi`), unauthenticated: the vendor's redirect target for a link started from a client surface. */
export const VENDOR_RETURN_PATH = '/connectors/{connectorId}/link/return';
/**
 * The Sign in with Slack return page (`PersonPagesApi`), unauthenticated: an offer's first leg proves, in the browser that opened it, that
 * the presser's own Slack account signs in, before the vendor's sign-in starts. Beside the return page, under the same base.
 */
export const VENDOR_SIGNED_IN_PATH = '/connectors/{connectorId}/link/signed-in';
/**
 * The Sign in with Slack redirect URI of a connector linkable from a client surface: its surface redirect with the return page replaced
 * by `VENDOR_SIGNED_IN_PATH`, so the origin and the stage are the surface redirect's own.
 */
export const vendorSignedInUriOf = (surfaceRedirectUri: string, connectorId: string): string => {
  const url = new URL(surfaceRedirectUri);
  const route = VENDOR_RETURN_PATH.replace('{connectorId}', connectorId);
  const base = url.pathname.endsWith(route) ? url.pathname.slice(0, -route.length) : '';
  return `${url.origin}${base}${VENDOR_SIGNED_IN_PATH.replace('{connectorId}', connectorId)}`;
};
/** The query parameter the offer's token rides in. */
export const VENDOR_OFFER_QUERY = 'offer';
/**
 * The confirm route on `PersonApi`, IAM-authorized: a session of the classification's vendor-link role (`connectorVendorLinkRoleName`)
 * may call it for the person and the pending link its session tags name alone.
 */
export const SURFACE_VENDOR_LINK_PATH = '/surface/{classification}/people/{personId}/vendor-links/{linkId}';
/**
 * A CLASSIFICATION'S VENDOR-LINK ROLE: a per-press session its person vend alone may assume, tagged with the person and the pending
 * link, which may call the confirm route for that person and that link alone. A fixed name, so the route's handler recognizes it.
 */
export const connectorVendorLinkRoleName = (resourcePrefix: string, classification: string): string => `${resourcePrefix}-connector-vendor-link-${classification}`;

/**
 * THE CONNECTORS A PERSON MAY LINK FROM A CLIENT SURFACE'S APP HOME: declared, linked by the vendor's OAuth under their own namespace,
 * and declaring the surface redirect, beside a declared client surface connector. Empty otherwise, so nothing of this exists then.
 */
export function surfaceLinkableConnectors<T extends { id: string; vendor: string; link?: { surfaceRedirectUri?: string }; personIssuer?: string; namespace?: string }>(entries: readonly T[]): T[] {
  if (!entries.some((c) => (TOKEN_LINK_VENDORS as readonly string[]).includes(c.vendor))) return [];
  return entries.filter((c) => !!c.link?.surfaceRedirectUri && !!(VENDORS as Record<string, { link?: unknown }>)[c.vendor]?.link
    && !c.personIssuer && (c.namespace === undefined || c.namespace === c.id));
}

/** The attributes a route's allocation or release writes on a conversation's row: its key, its own key list and when it changed. */
export const ROOM_LIST_ATTRIBUTES = ['channelArn', 'watchedRefs', 'updatedAt'] as const;

/**
 * The attributes a leg's consent or voicemail mark names (`consentToRefWatch`): its key, the mark it sets, and the room and
 * member its condition reads, so the mark lands only on the leg of that room and member.
 */
export const LEG_CONSENT_ATTRIBUTES = ['channelArn', 'consentedAt', 'voicemailAt', 'room', 'member'] as const;

/** The attributes a carrier opt-out names (`withdrawSmsConsent`): its key, the consent it removes, when it changed, and whose row it is. */
export const SMS_OPT_OUT_ATTRIBUTES = ['personId', 'smsConsent', 'updatedAt', 'personArn'] as const;

/** The one field a call into support reads of its conversation's row (`typeRelaysCall`): the type, whose relays it checks. */
export const CALL_ROUTE_ROW_ATTRIBUTES = ['conversationType'] as const;

/**
 * THE LEADING KEYS OF THE TELEPHONY KEYS a twilio connector's conversations watch (DESIGN-TELEPHONY section 7): each declared
 * connector's own classification's `sms-route` and `call-leg` watch items, for a grant that releases one key and nothing else.
 */
export function telephonyKeyPrefixes(entries: ReadonlyArray<Pick<ConnectorConfig, 'vendor' | 'telephony'>>): string[] {
  const classifications = [...new Set(entries.filter((e) => e.vendor === 'twilio' && e.telephony).map((e) => e.telephony!.classification))].sort();
  return classifications.flatMap((c) => [`watch#ref#${c}#sms-route#*`, `watch#ref#${c}#call-leg#*`]);
}

/**
 * THE GUEST ISSUER'S PHONE VERIFICATION, checked against the connectors (`guest.registration.phoneVerification`,
 * `lib/config/issuers.ts`): the connector it names must be a declared twilio connector with telephony, carrying the classification the
 * claim opens its conversation in, so the number it verifies belongs to a person that classification serves. Errors, empty when it holds.
 */
export function phoneVerificationErrors(connectorId: string | undefined, entries: readonly ConnectorConfig[], claimClassification: string | undefined): string[] {
  if (!connectorId) return [];
  const c = entries.find((e) => e.id === connectorId);
  if (!c) return [`guest.registration.phoneVerification names connector "${connectorId}", which is not declared`];
  if (c.vendor !== 'twilio' || !c.telephony) return [`guest.registration.phoneVerification names connector "${connectorId}", which is not a twilio connector with telephony`];
  if (!claimClassification) return ['guest.registration.phoneVerification is declared, but the deployment declares no registration claim'];
  if (c.telephony.classification !== claimClassification) {
    return [`guest.registration.phoneVerification names connector "${connectorId}", which carries "${c.telephony.classification}", not "${claimClassification}", the classification a claim opens its conversation in`];
  }
  if (!c.telephony.verificationNumber) {
    return [`guest.registration.phoneVerification names connector "${connectorId}", which declares no telephony.verificationNumber; a code is never placed from a conversation's number`];
  }
  return [];
}
