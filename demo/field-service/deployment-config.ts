/**
 * THE FIELD-SERVICE DEMO'S DEPLOYMENT CONFIGURATION, AS AN EXAMPLE: the `profiles` set, the conversation types and the issuer entries the
 * README shows for `backend/deploy.config.json`. Nothing reads this at deploy; an operator copies what it prints
 * (`npm run demo:visit -- config`) into their own deploy.config.json. `backend/test/demo/the-field-service-config-is-valid.test.ts`
 * checks it against the same synth rules a deploy applies.
 *
 * WHO REACHES WHAT. Classifications are a set, not a ladder: each clearance grants a declared set.
 *
 *   | Who                        | From                              | Reaches                          |
 *   |----------------------------|-----------------------------------|----------------------------------|
 *   | Customer                   | the customer pool issuer          | shared                           |
 *   | Technician or specialist   | Okta groups                       | shared, field                    |
 *   | Support                    | the employees' pool `support` group | basic, standard, premium, shared, field |
 *   | Other employees            | their existing groups             | basic, standard, premium (as before) |
 *
 * `shared` is the core shared audience (`audience: 'shared'`): a customer's own conversations with an assistant, and
 * every service visit, are held there, where support can read them and step in. `field` is the technicians' and
 * specialists' own classification, which no customer reaches.
 *
 * ONE DECLARED CLASSIFICATION PER EXACT UNION (`resolveHolderToken`). A person's clearance is the declared
 * classification whose grants are exactly the union of what they hold. An employee in `premium` and `support` holds
 * `support`'s own set, so they resolve to `support`. An employee in `premium` and `field` holds a union no
 * classification can declare, because every classification grants itself and that union holds no value beyond the five
 * it names: they are vended nothing, and an employee who needs field conversations is put in `support` instead. The
 * `field` clearance group is for the Okta technicians, whose only group it is.
 */
import { DEFAULT_PROFILES_CONFIG, type ProfilesConfig, type DeploymentClassification, type AssistantProfile } from '../../backend/lib/config/profiles.js';
import { routerRoleName } from '../../backend/lib/stacks/agent-classification-common.js';
import { DEFAULT_MESSAGE_FLOW, MAX_CONVERSATION_TTL_DAYS, type ConversationTypeConfig } from '../../backend/lib/config/conversation-types.js';
import { OWN_BUS_PREFIX } from '../../backend/lib/config/event-openers.js';

const shipped = (value: string): DeploymentClassification => {
  const c = DEFAULT_PROFILES_CONFIG.classifications.find((x) => x.value === value);
  if (!c) throw new Error(`the shipped catalog has no ${value}`);
  return c;
};
const shippedProfile = (name: string): AssistantProfile => {
  const p = DEFAULT_PROFILES_CONFIG.profiles.find((x) => x.name === name);
  if (!p) throw new Error(`the shipped catalog has no profile ${name}`);
  return p;
};

/** A small assistant stack: the shape the shipped customer classification uses. */
const SMALL_TOPOLOGY = {
  timeoutSeconds: 60, memorySize: 512, reservedConcurrency: 10, maxTokens: 4096,
  streaming: false, contextRouting: false, systemPromptParam: false, intentPackParam: true,
  richProcessor: true, handlerExperimentsIndex: false,
};

/** The deployment's `profiles` set for the demo: the shipped member set, plus `shared`, `field` and `support`. */
export const FIELD_SERVICE_PROFILES: ProfilesConfig = {
  classifications: [
    shipped('basic'),
    shipped('standard'),
    shipped('premium'),
    {
      value: 'shared', profile: 'visit-desk', audience: 'shared', grants: ['shared'], displayName: 'Shared with customers', badgeToken: 'cls-7',
      roles: ['primary', 'dispatch'],
      models: { selected: ['haiku', 'sonnet'], default: 'haiku' },
      topology: SMALL_TOPOLOGY,
    },
    {
      value: 'field', profile: 'field-assist', grants: ['shared', 'field'], releases: ['shared'], displayName: 'Field service', badgeToken: 'cls-8',
      models: { selected: ['haiku', 'sonnet'], default: 'sonnet' },
      topology: SMALL_TOPOLOGY,
    },
    {
      value: 'support', profile: 'support-desk', grants: ['basic', 'standard', 'premium', 'shared', 'field', 'support'], displayName: 'Support',
      models: { selected: ['haiku', 'sonnet'], default: 'sonnet' },
      topology: SMALL_TOPOLOGY,
    },
  ],
  profiles: [
    shippedProfile('concierge'),
    shippedProfile('analyst'),
    shippedProfile('advisor'),
    shippedProfile('ops-premium'),
    { name: 'visit-desk', displayName: 'Assistant', modelKey: 'haiku', classifierMode: 'llm', timeoutSeconds: 60, contextScope: 'granted', rateLimitPerHour: 60, attachmentsReadable: false },
    { name: 'dispatch-shared', displayName: 'Dispatch', modelKey: 'haiku', classifierMode: 'llm', timeoutSeconds: 60, contextScope: 'granted', rateLimitPerHour: 120, attachmentsReadable: false },
    { name: 'field-assist', displayName: 'Field Assistant', modelKey: 'sonnet', classifierMode: 'llm', timeoutSeconds: 60, contextScope: 'granted', rateLimitPerHour: 120, attachmentsReadable: true },
    { name: 'support-desk', displayName: 'Support Assistant', modelKey: 'sonnet', classifierMode: 'llm', timeoutSeconds: 60, contextScope: 'granted', rateLimitPerHour: 120, attachmentsReadable: true },
  ],
  groupClearance: { basic: 'basic', standard: 'standard', premium: 'premium', support: 'support', field: 'field' },
  membershipGroups: {
    ...DEFAULT_PROFILES_CONFIG.membershipGroups,
    // The help center's on-duty specialist, whom a field-service meeting calls in (Phase 4). It grants nothing.
    'fs-help-center-on-duty': 'field',
    // The support people on duty, whom a customer's `/person` brings into their visit (WT28). It requires `shared`, so only
    // people cleared for the visit's classification are ever added; it grants nothing.
    'support-on-duty': 'shared',
    // The help center's people, whose standing conversation (`help-center`) receives a visit's callback hand-off, and the one
    // of them on duty, who holds each callback task. Both require `support`; neither grants anything.
    'help-center': 'support',
    'help-center-on-duty': 'support',
  },
};

/**
 * THE DEPLOYMENT'S OWN POOL, for its employees, listing its classifications: an issuer reaches a shared classification only
 * by listing it beside a member one, so support's grants (`shared`, `field`) are within this entry's reach. `admin` keeps
 * the pool's administrators.
 */
export const DEPLOYMENT_POOL_ISSUER = {
  id: 'deployment',
  kind: 'cognito-pool',
  pool: 'self',
  admin: true,
  clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'shared', 'field', 'support', 'admin'] },
};

/**
 * THE CUSTOMER POOL, an issuer of its own (IDENTITY-PROVIDER-GUIDE, "A customer pool"): a Cognito user pool the owner
 * creates outside the deployment, whose people reach the shared classification and nothing else. Never `admin`.
 */
export const CUSTOMER_POOL_ISSUER = {
  id: 'customers',
  kind: 'cognito-pool',
  pool: 'us-east-1_CUSTOMERS',
  audience: ['customer-app-client-id'],
  displayName: { en: 'Customer sign-in' },
  clearance: { fixed: ['shared'], classifications: ['shared'] },
  outsidePeople: true,
};

/**
 * THE FIELD WORKFORCE'S OKTA ORG, an `oidc` entry read from claims (IDENTITY-PROVIDER-GUIDE, "Groups from your
 * provider"). Its groups are translated into AgentEchelon groups: technicians into `field`, help-center specialists into
 * `field` and the on-duty membership group. Never `admin`. Its people are provisioned before their first sign-in.
 *
 * THE SAME ORG MAY SIGN IN THE INTEGRATED INCIDENT EDITION'S CAST, which declares its own entry of this id with its own groups
 * (demo/portable-assistants/integrated/deployment-config.ts). Each demo declares only its own groups; a deployment running both
 * composes the two entries into one (`npm run demo:integrated -- config --with=field-service`), and only then does a person in an
 * FS- group and a Stratum- group together reach `field` and `premium` at once, which no classification declares, so they are
 * vended nothing: the two casts are kept apart.
 */
export const OKTA_ISSUER = {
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
    groups: { map: { 'FS-Technicians': 'field', 'FS-HelpCenter': ['field', 'fs-help-center-on-duty'] } },
    classifications: ['shared', 'field'],
  },
};

/**
 * THE SUPPORT QUEUE'S CONTACT CENTER (Phase 7, DESIGN-AMAZON-CONNECT): an `amazon-connect` connector on the owner's Connect
 * instance, whose one contact flow puts every task in the support queue. Its events are the instance's contact events on the
 * default bus, and its agents are provisioned under the deployment's pool by their Connect user id. An example: the instance,
 * the flow and the origin are the owner's.
 */
export const AMAZON_CONNECT_CONNECTOR = {
  id: 'support-desk',
  vendor: 'amazon-connect',
  subscribes: ['CONNECTED_TO_AGENT', 'DISCONNECTED', 'COMPLETED'],
  eventSource: 'aws.connect',
  classification: 'shared',
  personIssuer: 'deployment',
  contactCenter: {
    instanceArn: 'arn:aws:connect:us-east-1:111122223333:instance/11111111-2222-3333-4444-555555555555',
    contactFlowId: '66666666-7777-8888-9999-000000000000',
    appOrigin: 'https://chat.example.com',
    // THE INSTANCE'S AGENT WORKSPACE, the one origin besides the chat app's own that may frame it.
    workspaceOrigin: 'https://example-support.my.connect.aws',
  },
};

/**
 * THE VISIT'S TELEPHONY (Phase 5, DESIGN-TELEPHONY): a `twilio` connector on the owner's Twilio account. Its numbers are the
 * deployment's own, a text or a call to a member goes from them, and every route and leg is a key a visit conversation watches,
 * at `shared`, where the visit is. Its one secret, the account's auth token, is `<prefix>/connector/twilio-visit/twilio-auth-token`;
 * the salt numbers are hashed with is created by the deploy. An example: the account and the numbers are the owner's.
 */
export const TWILIO_CONNECTOR = {
  id: 'twilio-visit',
  vendor: 'twilio',
  telephony: {
    accountSid: 'AC00000000000000000000000000000000',
    numbers: ['+15005550006'],
    classification: 'shared',
    // THE DEMO'S SPEND LIMITS ON CALLS (SPEC-TELEPHONY FR20): an hour of calls carries at most 120 minutes, two calls run at once,
    // and a caller into support is held five minutes for an agent before the call ends with a callback (CC11).
    limits: { callMinutesPerHour: 120, concurrentCalls: 2, holdMinutes: 5 },
  },
};

/**
 * THE VISIT'S EVENTS (`backend/scripts/lib/service-visit-event.cjs` writes the same): the scheduling system puts them on the
 * deployment's own service bus (`ae:service`, declared by the openers below), each carrying `detail.instance` and the visit's id
 * (`detail.visitId`). The first opens a `service-visit` conversation and its workspace; every later one reaches them through the
 * key they watch.
 */
export const SERVICE_EVENT_SOURCE = 'ae.service';
/** The detail type of the event that opens a visit. */
export const SERVICE_VISIT_ASSIGNED = 'visit.assigned';
/** The detail types of the later events about a visit, each delivered to the conversations that watch its id. */
export const SERVICE_VISIT_STAGES = ['visit.travel_started', 'visit.eta', 'visit.arrived', 'visit.completed', 'visit.departed'] as const;
/** The deployment's own bus the visit's events are put on. */
export const SERVICE_BUS = `${OWN_BUS_PREFIX}service`;
/** The watched kind a visit's conversations name it by: the `service-visit#<id>` key. */
export const SERVICE_VISIT_KIND = 'service-visit';

/**
 * THE DEMO'S CONVERSATION TYPES (`conversationTypes` in deploy.config.json, DESIGN-CONVERSATION-TYPES section 8): the visit, the
 * technician's workspace and the help center's standing conversation, declared by this deployment beside the core types. A
 * deployment that does not declare them has none of them, no service bus and no Help Center.
 */
export const FIELD_SERVICE_CONVERSATION_TYPES: Record<string, ConversationTypeConfig> = {
  // ── A SERVICE VISIT: THE CUSTOMER AND THE PERSON ASSIGNED TO THE VISIT, IN ONE CONVERSATION ─────────────────────
  //
  // Opened by the deployment's own scheduling system when a visit is assigned, and reached by every later event about
  // that visit through the key it watches (DESIGN-EVENT-TARGETS): each stage's notice is a workflow on the dispatch role's
  // version, posted by that assistant, never typed by a person.
  //
  //   `classifications: ['shared']`: a shared classification (`audience: 'shared'`), whose conversations hold the
  //     deployment's own people and its customers. A deployment that declares no `shared` classification does not serve
  //     the type, and its opener's rule is never built.
  //   `standalone`: a visit concerns no other conversation; it is about the visit the event names.
  //   `people` names the two people the event carries beside the one it is for: the assignee (the lead, its moderator,
  //     admitted only as one of the deployment's own people) and the customer (a member only). Each is admitted against
  //     the classification, and a refused one is not added (`backend/lambda/src/lib/event-named-people.ts`).
  //   `eventBus: 'ae:service'`: the deployment's own service bus, whose policy admits only `ae.service`, put by the principals
  //     the deployment declares (`eventBusPublishers`), so an `ae.service` event on the default bus opens nothing.
  //   `watches: { kind: 'service-visit' }` records the visit id, so a later event for that visit reaches this conversation.
  //   Both roles are `visibleToGuests`, so a notice to the room may name the assignee to the customer.
  //   `capabilities` turns sharing and Battle Mode off: the conversation's customer is outside the deployment.
  //   `workflowOwner: { assistantRole: 'dispatch' }` runs its notices on the dispatch role's version where the deployment
  //     declares that role (`dispatch-<classification>`), and on the primary's where it does not.
  //   `expiration` is an incident's 30 days, counted from the last message.
  'service-visit': {
    // A TEXT, A CALL'S LINES AND AN EMAIL REPLY are posted into the visit by the relay, attributed to the member (DESIGN-TELEPHONY).
    relays: ['email', 'sms', 'call'],
    name: '{{label}}',
    classifications: ['shared'],
    driftEnabled: false,
    messageFlow: DEFAULT_MESSAGE_FLOW,
    optionalAgents: ['dispatch-shared'],
    workflowOwner: { assistantRole: 'dispatch' },
    // A CUSTOMER CAN ALWAYS BRING SUPPORT INTO THEIR VISIT (WT28): `/person` adds the on-duty support people, whose group
    // requires the classification, to this same conversation.
    escalation: { role: 'support' },
    initiation: 'alert',
    standalone: true,
    capabilities: { sharing: false, battle: false },
    openedBy: [{
      eventBus: SERVICE_BUS, source: SERVICE_EVENT_SOURCE, detailType: SERVICE_VISIT_ASSIGNED, matchInstance: true,
      fields: { forPerson: '$.detail.assignee', topicLabel: '$.detail.label', summary: '$.detail.summary' },
      people: { assignee: '$.detail.assignee', customer: '$.detail.customer' },
      watches: { kind: SERVICE_VISIT_KIND, path: '$.detail.visitId' },
    }],
    // THE TECHNICIAN'S MANUAL ARRIVED AND LEAVING (PLAN Phase 6), where location is denied: the assignee alone sends `/arrived` and
    // `/leaving`, each putting the stage a tracker would on the service bus, for the visit the conversation watches.
    manualStages: { role: 'assignee', kind: SERVICE_VISIT_KIND, eventBus: SERVICE_BUS, source: SERVICE_EVENT_SOURCE, stages: { arrived: { detailType: 'visit.arrived', label: 'Arrived' }, leaving: { detailType: 'visit.departed', label: 'Leaving' } } },
    expiration: { days: 30, criterion: 'LAST_MESSAGE_TIMESTAMP' },
    participants: {
      participantRoles: {
        assignee: { from: [{ event: 'person', field: 'assignee' }], holders: 'one', visibleToGuests: true, confers: { moderator: true } },
        customer: { from: [{ event: 'person', field: 'customer' }], holders: 'one', visibleToGuests: true },
        // SUPPORT, added on request only (`escalation`): the on-duty support people, each admitted against the classification.
        support: { from: [{ group: 'support-on-duty' }], holders: 'many', visibleToGuests: true },
        // THE CONTACT CENTER'S AGENT, added by a workflow once a connector fact names the agent Connect connected (WT127).
        agent: { from: [{ fact: true }], holders: 'one', visibleToGuests: true },
      },
      // THE ASSIGNEE HOSTS THE VISIT'S MEETINGS, one of the deployment's own people; a customer never hosts (`meeting-host.ts`).
      meetingHost: ['assignee'],
    },
  },

  // ── A SERVICE VISIT'S PRIVATE WORKSPACE: THE PERSON ASSIGNED AND THE CLASSIFICATION'S ASSISTANT, NO CUSTOMER ─────────────
  //
  // Opened by the same event that opens the visit (`visit.assigned` on the service bus), at a member classification the
  // deployment declares for its field workforce (`field`), so the technician's diagnosis never sits where the customer reads.
  //
  //   `people` names the assignee alone: the customer's field is never read here, so nobody the event names as the customer
  //     is resolved for this conversation. The assignee is admitted against the classification as the lead; a person whose
  //     clearance does not reach it (a customer's `shared`, whatever field names them) refuses the open.
  //   `watches: { kind: 'service-visit' }` records the visit id at this classification, so one visit opens one workspace (a
  //     second event for a live key opens nothing), and the visit's hand-offs reach it by that key.
  //   `capabilities` turns sharing and Battle Mode off; the workspace is the assignee's and the assistant's.
  //   Its workflows are the classification primary's, whose version troubleshoots from the technician's photos.
  'visit-workspace': {
    // A reply by email to a notice about the conversation is posted by the relay, attributed to the person.
    relays: ['email'],
    name: '{{label}}',
    classifications: ['field'],
    driftEnabled: false,
    messageFlow: DEFAULT_MESSAGE_FLOW,
    initiation: 'alert',
    standalone: true,
    capabilities: { sharing: false, battle: false },
    openedBy: [{
      eventBus: SERVICE_BUS, source: SERVICE_EVENT_SOURCE, detailType: SERVICE_VISIT_ASSIGNED, matchInstance: true,
      fields: { forPerson: '$.detail.assignee', topicLabel: '$.detail.label', summary: '$.detail.summary' },
      people: { technician: '$.detail.assignee' },
      watches: { kind: SERVICE_VISIT_KIND, path: '$.detail.visitId' },
    }],
    expiration: { days: 30, criterion: 'LAST_MESSAGE_TIMESTAMP' },
    participants: {
      participantRoles: {
        technician: { from: [{ event: 'person', field: 'technician' }], holders: 'one', confers: { moderator: true } },
        // THE HELP CENTER'S ON-DUTY SPECIALIST, added for a call alone (`add` with `during: 'meeting'`): the group's people the
        // classification admits, each holding it until the call ends or its backstop fires (`backend/lambda/src/lib/call-holdings.ts`).
        specialist: { from: [{ group: 'fs-help-center-on-duty' }], holders: 'many' },
      },
      meetingHost: ['technician'],
    },
  },

  // ── THE HELP CENTER'S STANDING CONVERSATION ──────────────────────────────────────────────────────
  //
  // Where a help center works the callbacks another team hands it: a hand-off attached to this type's team room starts its run
  // here, and the run's `callback` task is held by the person on duty. Opened once by the platform (`initiation: 'system'`),
  // as the operations team's room is, at a member classification the deployment declares for its support staff (`support`).
  //
  //   `membershipSource: { group: 'help-center' }` makes it the help center's: its people are that membership group, which
  //     requires the classification, kept in sync as an ops room's are.
  //   `help-center`, the one holder of the `help-center-on-duty` group, leads it and holds each callback task, so a task step
  //     names the role (`by: { participantRole: 'help-center' }`) and never a person.
  //   Its workflows are the classification primary's.
  'help-center': {
    // A reply by email to a notice about the conversation is posted by the relay, attributed to the person.
    relays: ['email'],
    name: 'Help Center',
    classifications: ['support'],
    membershipSource: { group: 'help-center' },
    driftEnabled: true,
    messageFlow: DEFAULT_MESSAGE_FLOW,
    initiation: 'system',
    capabilities: { battle: false },
    participants: {
      participantRoles: {
        'help-center': { from: [{ group: 'help-center-on-duty' }], holders: 'one', confers: { moderator: true } },
      },
      meetingHost: ['help-center'],
    },
    expiration: { days: MAX_CONVERSATION_TTL_DAYS, criterion: 'LAST_MESSAGE_TIMESTAMP' },
  },
};

/**
 * WHAT THE TECHNICIAN IS TOLD OF A MANUAL ARRIVED OR LEAVING, in the visit's words: the shared classification's own templates of
 * the platform's generic `manual-stage-sent` and `manual-stage-refused` (files under `templates/`), so every assistant in a visit
 * says them. `manual-stage-sent` words each stage as its form (`chat.arrived`, `chat.leaving`).
 */
export const MANUAL_STAGE_TEMPLATES: readonly string[] = ['manual-stage-sent', 'manual-stage-refused'];

/**
 * WHO PUTS ON THE SERVICE BUS (`eventBusPublishers.service`): the scheduling system's role (here, the operator who runs
 * `npm run demo:visit`) and the shared classification's router workflows function, which puts a technician's manual Arrived
 * and Leaving (`/arrived`, `/leaving`, PLAN Phase 6) on the turn's hand-off. The bus admits `ae.service` from these principals alone. An example: the account and
 * the operator's role are the owner's; the router's role name is the deployment's own (`routerRoleName`).
 */
export const EVENT_BUS_PUBLISHERS = {
  service: [
    'arn:aws:iam::111122223333:role/visit-scheduler',
    `arn:aws:iam::111122223333:role/${routerRoleName('shared', 'workflows')}`,
  ],
};

/**
 * THE TECHNICIAN'S PHONE MOVES THE VISIT (`locationTracking`, PLAN Phase 6): a `field` person's app publishes their own position to the
 * deployment's tracker, and the bridge puts the visit's stages on the service bus as its declared publisher (its role is created
 * beside the bus and named there by the platform). `visit.assigned` binds the assignee to the visit and the site its `siteLat` and
 * `siteLon` name; the visit's departure ends it, which the bridge unbinds on itself, so no end event is declared. A visit is
 * completed at the site, before the technician leaves: completion leaves the binding in place, and the departure that follows is
 * still put, which the rating wait (`RATING_STAGES`, `visit-workflows.ts`) needs beside the completion. A newer assignment of the
 * same technician replaces the binding. The same stage names `VISIT_STAGE_OF` maps (`visit-location.ts`).
 */
export const LOCATION_TRACKING = {
  classification: 'field',
  bus: 'service',
  source: SERVICE_EVENT_SOURCE,
  assignment: { detailType: 'visit.assigned', subject: 'visitId', person: 'assignee', siteLat: 'siteLat', siteLon: 'siteLon' },
  ends: [] as string[],
  stages: { started: 'visit.travel_started', eta: 'visit.eta', arrived: 'visit.arrived', departed: 'visit.departed' },
  etaThresholdMinutes: 5,
};

/**
 * EVERYTHING `npm run demo:visit -- config` PRINTS for `deploy.config.json`, as one fragment to compose: the profiles set, the
 * conversation types, the two issuer entries, the service bus's publishers and the location tracking. Its connectors (`TWILIO_CONNECTOR`,
 * `AMAZON_CONNECT_CONNECTOR`) carry the deployer's own accounts and are added by hand (README, Phases 7 and 8).
 */
export function fieldServiceDeployFragment() {
  return { profiles: FIELD_SERVICE_PROFILES, conversationTypes: FIELD_SERVICE_CONVERSATION_TYPES, issuers: [CUSTOMER_POOL_ISSUER, OKTA_ISSUER], eventBusPublishers: EVENT_BUS_PUBLISHERS, locationTracking: LOCATION_TRACKING };
}