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
import { type ProfilesConfig } from '../../backend/lib/config/profiles.js';
import { type ConversationTypeConfig } from '../../backend/lib/config/conversation-types.js';
/** The deployment's `profiles` set for the demo: the shipped member set, plus `shared`, `field` and `support`. */
export declare const FIELD_SERVICE_PROFILES: ProfilesConfig;
/**
 * THE DEPLOYMENT'S OWN POOL, for its employees, listing its classifications: an issuer reaches a shared classification only
 * by listing it beside a member one, so support's grants (`shared`, `field`) are within this entry's reach. `admin` keeps
 * the pool's administrators.
 */
export declare const DEPLOYMENT_POOL_ISSUER: {
    id: string;
    kind: string;
    pool: string;
    admin: boolean;
    clearance: {
        groups: boolean;
        classifications: string[];
    };
};
/**
 * THE CUSTOMER POOL, an issuer of its own (IDENTITY-PROVIDER-GUIDE, "A customer pool"): a Cognito user pool the owner
 * creates outside the deployment, whose people reach the shared classification and nothing else. Never `admin`.
 */
export declare const CUSTOMER_POOL_ISSUER: {
    id: string;
    kind: string;
    pool: string;
    audience: string[];
    displayName: {
        en: string;
    };
    clearance: {
        fixed: string[];
        classifications: string[];
    };
    outsidePeople: boolean;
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
export declare const OKTA_ISSUER: {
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
                'FS-Technicians': string;
                'FS-HelpCenter': string[];
            };
        };
        classifications: string[];
    };
};
/**
 * THE SUPPORT QUEUE'S CONTACT CENTER (Phase 7, DESIGN-AMAZON-CONNECT): an `amazon-connect` connector on the owner's Connect
 * instance, whose one contact flow puts every task in the support queue. Its events are the instance's contact events on the
 * default bus, and its agents are provisioned under the deployment's pool by their Connect user id. An example: the instance,
 * the flow and the origin are the owner's.
 */
export declare const AMAZON_CONNECT_CONNECTOR: {
    id: string;
    vendor: string;
    subscribes: string[];
    eventSource: string;
    classification: string;
    personIssuer: string;
    contactCenter: {
        instanceArn: string;
        contactFlowId: string;
        appOrigin: string;
        workspaceOrigin: string;
    };
};
/**
 * THE VISIT'S TELEPHONY (Phase 5, DESIGN-TELEPHONY): a `twilio` connector on the owner's Twilio account. Its numbers are the
 * deployment's own, a text or a call to a member goes from them, and every route and leg is a key a visit conversation watches,
 * at `shared`, where the visit is. Its one secret, the account's auth token, is `<prefix>/connector/twilio-visit/twilio-auth-token`;
 * the salt numbers are hashed with is created by the deploy. An example: the account and the numbers are the owner's.
 */
export declare const TWILIO_CONNECTOR: {
    id: string;
    vendor: string;
    telephony: {
        accountSid: string;
        numbers: string[];
        classification: string;
        limits: {
            callMinutesPerHour: number;
            concurrentCalls: number;
            holdMinutes: number;
        };
    };
};
/**
 * THE VISIT'S EVENTS (`backend/scripts/lib/service-visit-event.cjs` writes the same): the scheduling system puts them on the
 * deployment's own service bus (`ae:service`, declared by the openers below), each carrying `detail.instance` and the visit's id
 * (`detail.visitId`). The first opens a `service-visit` conversation and its workspace; every later one reaches them through the
 * key they watch.
 */
export declare const SERVICE_EVENT_SOURCE = "ae.service";
/** The detail type of the event that opens a visit. */
export declare const SERVICE_VISIT_ASSIGNED = "visit.assigned";
/** The detail types of the later events about a visit, each delivered to the conversations that watch its id. */
export declare const SERVICE_VISIT_STAGES: readonly ["visit.travel_started", "visit.eta", "visit.arrived", "visit.completed", "visit.departed"];
/** The deployment's own bus the visit's events are put on. */
export declare const SERVICE_BUS = "ae:service";
/** The watched kind a visit's conversations name it by: the `service-visit#<id>` key. */
export declare const SERVICE_VISIT_KIND = "service-visit";
/**
 * THE DEMO'S CONVERSATION TYPES (`conversationTypes` in deploy.config.json, DESIGN-CONVERSATION-TYPES section 8): the visit, the
 * technician's workspace and the help center's standing conversation, declared by this deployment beside the core types. A
 * deployment that does not declare them has none of them, no service bus and no Help Center.
 */
export declare const FIELD_SERVICE_CONVERSATION_TYPES: Record<string, ConversationTypeConfig>;
/**
 * WHAT THE TECHNICIAN IS TOLD OF A MANUAL ARRIVED OR LEAVING, in the visit's words: the shared classification's own templates of
 * the platform's generic `manual-stage-sent` and `manual-stage-refused` (files under `templates/`), so every assistant in a visit
 * says them. `manual-stage-sent` words each stage as its form (`chat.arrived`, `chat.leaving`).
 */
export declare const MANUAL_STAGE_TEMPLATES: readonly string[];
/**
 * WHO PUTS ON THE SERVICE BUS (`eventBusPublishers.service`): the scheduling system's role (here, the operator who runs
 * `npm run demo:visit`) and the shared classification's router workflows function, which puts a technician's manual Arrived
 * and Leaving (`/arrived`, `/leaving`, PLAN Phase 6) on the turn's hand-off. The bus admits `ae.service` from these principals alone. An example: the account and
 * the operator's role are the owner's; the router's role name is the deployment's own (`routerRoleName`).
 */
export declare const EVENT_BUS_PUBLISHERS: {
    service: string[];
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
export declare const LOCATION_TRACKING: {
    classification: string;
    bus: string;
    source: string;
    assignment: {
        detailType: string;
        subject: string;
        person: string;
        siteLat: string;
        siteLon: string;
    };
    ends: string[];
    stages: {
        started: string;
        eta: string;
        arrived: string;
        departed: string;
    };
    etaThresholdMinutes: number;
};
/**
 * EVERYTHING `npm run demo:visit -- config` PRINTS for `deploy.config.json`, as one fragment to compose: the profiles set, the
 * conversation types, the two issuer entries, the service bus's publishers and the location tracking. Its connectors (`TWILIO_CONNECTOR`,
 * `AMAZON_CONNECT_CONNECTOR`) carry the deployer's own accounts and are added by hand (README, Phases 7 and 8).
 */
export declare function fieldServiceDeployFragment(): {
    profiles: ProfilesConfig;
    conversationTypes: Record<string, ConversationTypeConfig>;
    issuers: ({
        id: string;
        kind: string;
        pool: string;
        audience: string[];
        displayName: {
            en: string;
        };
        clearance: {
            fixed: string[];
            classifications: string[];
        };
        outsidePeople: boolean;
    } | {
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
                    'FS-Technicians': string;
                    'FS-HelpCenter': string[];
                };
            };
            classifications: string[];
        };
    })[];
    eventBusPublishers: {
        service: string[];
    };
    locationTracking: {
        classification: string;
        bus: string;
        source: string;
        assignment: {
            detailType: string;
            subject: string;
            person: string;
            siteLat: string;
            siteLon: string;
        };
        ends: string[];
        stages: {
            started: string;
            eta: string;
            arrived: string;
            departed: string;
        };
        etaThresholdMinutes: number;
    };
};
