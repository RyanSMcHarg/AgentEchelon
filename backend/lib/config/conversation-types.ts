/**
 * Conversation-type configuration — the per-conversation policy bundle.
 *
 * A *conversation type* is a named, configurable profile that decides how a
 * conversation behaves: which agents are enrolled by default, which
 * communication channels are available, whether live drift detection runs, and
 * what security classification it maps to. Today's classifications (`basic` /
 * `standard` / `premium`) are simply the conversation types that ship; further
 * types (`guest`, `authenticated`, `engagement`, `support`, …) are additional
 * types a deployer can add HERE without touching handler code.
 *
 * **Conversation type ≠ Chime channel privacy.** Chime's `PRIVATE`/`PUBLIC`
 * mode (and the `conversationType: 'private'` channel tag) is an
 * orthogonal platform concept; this registry is OUR policy layer.
 *
 * **Conversation type ≠ classification (deliberately).** The IAM Layer-1
 * channel-join boundary (`agent-classification-common.classificationChannelScopedAllow` +
 * the router answering at the channel's classification) is fail-closed and depends on a CLOSED set of
 * classifications, each declaring the grants it reaches (ADR-046: a set, not a ladder - there is no
 * rank, and an undeclared grant set reaches nothing rather than falling back to a floor). Conversation
 * types are meant to proliferate and are not a closed set at all (what would `guest` versus
 * `engagement` even be compared on?). So each type *carries* a `classification` - the closed,
 * IAM-evaluated axis - rather than being one. This keeps the deny-tested security boundary intact
 * while the type catalogue grows. See SPEC-CONVERSATION-SECURITY.
 */

import type { Classification } from './model-strategy';
import { carriedRelayVias, type RelayVia } from '../../lambda/src/lib/relay-vias';
import { knownRelayVias, type ConnectorRef } from './connectors';
import { OPS_EVENT_SOURCE, OPS_INCIDENT_OPENED, PLATFORM_EVENT_FIELDS, REF_KIND, installOwnEventBuses, ownBusesOf, watchedKindSources, type EventOpener } from './event-openers';

/** A conversation-type key. Open-ended (string) by design — deployers add types
 *  to {@link CONVERSATION_TYPES} without a type-system change. A type key is never
 *  a classification value: the two are different axes, and sharing a word made one
 *  read as the other (`conversation-type-keys-are-not-classifications.test.ts`). */
export type ConversationTypeKey = string;

/** What starts a conversation of this type. Default `'user'` (someone opens a
 *  chat). `'schedule'` = EventBridge (proactive briefing); `'system'`/`'alert'`
 *  = a service/alert webhook with NO human creator JWT (e.g. incident triage) —
 *  the trigger boundary must be authenticated and the assistant acts as bot bearer. */
export type Initiation = 'user' | 'system' | 'schedule' | 'alert';

/**
 * WHAT A MEETING ALLOWS (SPEC-ASSISTANT-MEETINGS FR43), declared on the type its conversation is opened as. Being in a
 * meeting's conversation gives nothing in the conversation it was started from: a person is added there only by that
 * conversation's own rules.
 */
export interface MeetingSettings {
  /**
   * Whether a member of the conversation the meeting was started from may join it, which adds them to the meeting's
   * conversation alone. False: only the people the meeting's conversation already holds may join.
   */
  parentMembersJoin: boolean;
  /**
   * Whether people who are not members of the conversation it was started from may be added to it, to the meeting's
   * conversation alone, by a proposal its host or a moderator confirms (`add_to_meeting`, `lib/meeting-invites.ts`).
   * False or absent: only the conversation's own members join.
   */
  addedPeople?: boolean;
}

/**
 * Which message flow a conversation associates, as a KEY the deployment resolves to a channel-flow ARN.
 *
 * Open string for growth, the same way {@link ConversationTypeKey} is: a deployment that publishes a
 * second flow names it here without a type-system change. `'default'` is the flow every deployment
 * publishes and every shipped conversation type names.
 *
 * NOT SETTABLE FROM AN ASSISTANT PROFILE, and that is a boundary rather than an omission. A profile is
 * behavior - what an assistant says and which tools it may pick - and it carries selections rather than
 * references precisely so scope cannot travel through it. Message routing is conversation
 * infrastructure: it decides whether anybody can be addressed at all, it is associated at creation by the
 * principal that created the conversation, and an assistant editing it would be an assistant editing the
 * room it sits in. `versioned-profile-omits-deploy-time-fields.test.ts` is where that is enforced.
 */
export type MessageFlowKey = 'default' | (string & {});

/**
 * ── TWO RETENTION AXES, AND THEY ARE NOT THE SAME NUMBER ─────────────────────────────────────────
 *
 * Amazon Chime SDK has two independent mechanisms, and one constant used to serve both - which is how
 * a deployed 90 day message limit got described as bounding a 15 year conversation lifetime. It does
 * not. Nothing about pruning messages stops a channel existing.
 *
 *   MESSAGE_RETENTION_DAYS      `ChannelRetentionSettings.RetentionDays`, set app-instance-wide by the
 *                               retention custom resource. Deletes MESSAGES older than this in every
 *                               channel. The channel survives, emptied of old content.
 *
 *   MAX_CONVERSATION_TTL_DAYS   the limit on a type's `ExpirationSettings.ExpirationDays`, applied
 *                               per channel at creation. Deletes the WHOLE CONVERSATION - membership,
 *                               name and all - once the criterion is met.
 *
 * THE LIVE WINDOW IS SHORTER THAN THE CONVERSATION, AND SHORTER THAN THE ARCHIVE. Three periods, each
 * sized for its own job, and they are deliberately not equal:
 *
 *   ninety days    how much conversation is LIVE in Amazon Chime SDK - what the client renders and what
 *                  the assistant reads for context. A working window, not a record.
 *   nine months    how long the CONVERSATION itself exists, counted from its last message.
 *   indefinite     the S3/Athena archive, which outlives both and is the durable record.
 *
 * ARCHIVE LENGTH ABOVE LIVE LENGTH IS THE POINT, not a gap to close. The archive is
 * the system of record for history, telemetry, compliance and analytics - it is NOT a read path for the
 * chat client, and nothing is missing because the client does not consult it. A reader who takes
 * "system of record" (tenet D7) to mean "what a person sees" will conclude a backfill is absent and be
 * wrong about the design rather than right about a defect. That mistake was made here once.
 *
 * All three periods are configurable per deployment: the live window by `MESSAGE_RETENTION_DAYS`, the
 * conversation by a type's `expiration` under `MAX_CONVERSATION_TTL_DAYS`, and the archive by its own
 * S3 lifecycle. A deployment wanting a longer live window raises the first, which is non-destructive.
 *
 * ONE RESIDUAL WORTH KNOWING, and it is a copy problem rather than a retention one: past the live
 * window the client's empty-transcript branch renders the NEW-conversation greeting, so an old
 * conversation reads as one that has never been used. That is worth fixing on its own terms and changes
 * none of the periods above.
 *
 * The ORDERING is asserted rather than assumed - see `no-type-exceeds-the-retention-limit`. The
 * reverse (messages outliving the conversation) would be incoherent: content with no room.
 */

/** Messages older than this are deleted from EVERY channel. Set once, app-instance-wide. */
export const MESSAGE_RETENTION_DAYS = 90;

/**
 * The limit on how long a CONVERSATION may live, in days. Nine months, counted from its last
 * message, which is the criterion every shipped type uses: an idle conversation ages out, an active
 * one does not.
 *
 * A TYPE'S OWN VALUE IS A MAXIMUM, NOT A DEFAULT. A conversation may elect to keep less than its type
 * allows and never more, so the two bounds compose: the type caps a conversation, and this caps the
 * type.
 *
 * LOWERING IT IS A ONE-WAY DOOR for conversations already created - their `ExpirationSettings` were
 * stamped at creation, so a reduction binds new conversations and leaves existing ones on the old
 * value until something updates them. Raising it is safe and binds new conversations only.
 */
export const MAX_CONVERSATION_TTL_DAYS = 270;

/**
 * @deprecated Use {@link MESSAGE_RETENTION_DAYS} for message pruning or
 * {@link MAX_CONVERSATION_TTL_DAYS} for how long a conversation lives. The single name served both and
 * made them look like one decision; it is kept only so an out-of-tree reader is pointed at the split
 * rather than at a missing export.
 */
export const MAX_CONVERSATION_RETENTION_DAYS = MESSAGE_RETENTION_DAYS;

/** The flow every deployment publishes, and the one every shipped conversation type names. */
export const DEFAULT_MESSAGE_FLOW: MessageFlowKey = 'default';

/**
 * Which flow a conversation gets, resolved through the levels that may declare one.
 *
 * THE PRECEDENCE, most specific first:
 *   1. the CONVERSATION - a single conversation overriding its type. **NOT DECLARABLE YET**; there is no
 *      field for it, because nothing stamps a per-conversation policy snapshot (FR13).
 *   2. the CONVERSATION TYPE - `messageFlow` below.
 *   3. the CLASSIFICATION - **NOT DECLARABLE YET.** A classification has no flow field today.
 *   4. the PROJECT default - {@link DEFAULT_MESSAGE_FLOW}, which is where every deployment sits now.
 *
 * Today every level that exists resolves to the same value, so this returns `'default'` for every
 * conversation on every deployment. That is the expected state rather than a placeholder: the function
 * exists so the two missing levels have one named place to go, instead of each caller growing its
 * own idea of precedence the first time a deployment needs two flows.
 */
export function resolveMessageFlowKey(typeKey: string): MessageFlowKey {
  return getConversationTypeConfig(typeKey).messageFlow || DEFAULT_MESSAGE_FLOW;
}

/** A communication transport available to a conversation. `'chat'` (Chime
 *  messaging) is the default + the hub. Non-chat transports are PROVIDED by a
 *  connector (Twilio voice/SMS, Chime SDK Meetings); their artifacts are
 *  summarized back INTO the conversation. Open string for growth. */
export type CommsChannel = 'chat' | 'voice' | 'sms' | 'video' | 'email' | 'briefing' | (string & {});

/** Feature toggles beyond drift. Open bag — drift stays its own top-level field
 *  (`driftEnabled`) because it shipped first and is consumed today; future
 *  capabilities (tasks/battle/…) land here without disturbing it. */
export interface Capabilities {
  tasks?: boolean;
  battle?: boolean;
  [capability: string]: boolean | undefined;
}

/**
 * WHERE A CONVERSATION'S PEOPLE COME FROM, AND WHAT KEEPS IT THAT WAY (DESIGN-CONVERSATION-TYPES §6).
 *
 * A type that declares a source has an ALLOWED SET - the members of an identity-provider `group`, the
 * subjects in a `list`, or the union of both - and declaring one means enforcing it: the creator adds
 * the set, and the membership reconcile keeps the conversation's HUMANS equal to it, adding a person who
 * joins the group and removing one who leaves. Assistants are never touched; they come from
 * `defaultAgents`. A person the conversation's classification does not admit is never added, and that
 * is a settled state rather than a discrepancy to retry.
 *
 * A TYPE THAT DECLARES NO SOURCE IS MANUAL: the opener is a member, everybody else is added by a person,
 * and nothing reconciles it. On a type that DOES declare one, sharing is refused, because an invited
 * person would be silently removed by the next reconcile.
 */
export interface MembershipSource {
  /** An identity-provider group whose members are the conversation's people. */
  group?: string;
  /** Explicit subjects (identity-provider usernames / subs) admitted alongside, or instead of, a group. */
  list?: string[];
}

/** Who participates and how non-creator humans are brought in. `seed` = members
 *  admitted at creation; `mayAdmit` = roles that can be pulled in on demand;
 *  `resolveVia` = connectors that turn "bring in a <role>" into a concrete
 *  identity (Salesforce/ServiceNow routing, on-call rotation). All resolved
 *  participants are admitted at the channel's classification — connectors feed
 *  admission, never bypass it. */
export interface ParticipantPolicy {
  seed?: string[];
  mayAdmit?: string[];
  resolveVia?: ConnectorRef[];
  /**
   * The participant role a member holds when no source names them for any role (DESIGN-CONVERSATION-TYPES section
   * 6.1). Applied when the holdings are read, over the conversation's live members, so it is never stored.
   */
  defaultRole?: string;
  /** The participant roles people hold in a conversation of this type, by name. See {@link ParticipantRoleDeclaration}. */
  participantRoles?: Record<string, ParticipantRoleDeclaration>;
  /**
   * WHO HOSTS A MEETING HELD FROM A CONVERSATION OF THIS TYPE (SPEC-ASSISTANT-MEETINGS FR50): participant roles of
   * `holders: 'one'`, and every person holding one of them is a host. A host starts the meeting, starts it again after it
   * ended and ends it for everyone; members join it while it runs. Absent, or none held: whoever starts it hosts it.
   */
  meetingHost?: readonly string[];
  /**
   * WHO JOINS A MEETING HELD FROM A CONVERSATION OF THIS TYPE WITH THEIR MICROPHONE ON (SPEC-ASSISTANT-MEETINGS FR51):
   * the holders of these participant roles, where a role the type gives every member by default (`defaultRole`) counts
   * for the conversation's members. Everyone else, such as a person added to the meeting alone, joins muted and may
   * unmute themselves. The meeting function decides it at each join and tells the app (`startMuted`). Absent: everyone
   * joins with their microphone on.
   */
  meetingSpeakers?: readonly string[];
}

/**
 * WHERE A PARTICIPANT ROLE'S HOLDERS COME FROM (DESIGN-CONVERSATION-TYPES section 6.1). Tried in order; the first source
 * that names anyone decides. `lib/config/participant-roles.ts` holds the rules synthesis applies to each.
 */
export type ParticipantRoleSource =
  /** A person field the opening event names, which the creator resolves to an AppInstanceUser: `forPerson`. */
  | { event: 'forPerson' }
  /**
   * A NAMED person field of the opening event, which every opener of the type declares in `people` (`technician`,
   * `customer`). The creator resolves it as it resolves `forPerson`, admits the person against the conversation's
   * classification, and adds them as a member; a person the classification does not admit holds nothing.
   */
  | { event: 'person'; field: string }
  /** A declared membership group's admitted members. */
  | { group: string }
  /**
   * THE PERSON A CONNECTOR FACT NAMES (WT127): the receiver resolved and admitted them, and the router confirmed its record,
   * before a workflow's add step (`AddStep`) asks the creator to add them. Filled by that step alone, never at creation.
   */
  | { fact: true }
  /** A lookup of who holds a role through a connector the type lists in `participants.resolveVia`. */
  | { resolveVia: string; op: 'lookupRole'; args?: Record<string, string> }
  /** The participant role an invitation records. */
  | { invitation: true }
  /** The person whose confirmed request created the conversation. */
  | { creator: true }
  /** Member trust: the role a creating application asserts. Read as `host:role` and never deciding. */
  | { host: true };

/** One participant role a type declares. A function a person holds in one conversation, never an assistant role or an IAM role. */
export interface ParticipantRoleDeclaration {
  /** Tried in order; the first source that names anyone decides. Empty only for the type's `defaultRole`. */
  from: ParticipantRoleSource[];
  /** Default `many`. */
  holders?: 'one' | 'many';
  /** A holder who is not yet a member is added, through admission. */
  adds?: boolean;
  /** An invitation may record it. Default false. */
  invitable?: boolean;
  /** Its holding may be said in a room a guest or a link session reads. Default false. */
  visibleToGuests?: boolean;
  confers?: {
    /** A moderator of this one channel, recorded with origin `participantRole:<name>`. Default false. */
    moderator?: boolean;
    /** The message template a workflow's `fromRole: template` greets the holder with. */
    template?: string;
    /** The prompt template an agent step's `fromRole: brief` drafts the holder's brief from. */
    brief?: string;
    /** Addressable as `{ participantRole: '<name>' }` and readable as `participantRole:<name>`. Default true. */
    audience?: boolean;
  };
}

/** Chime channel-expiration criterion: age since creation, or since the last message. */
export type ExpirationCriterion = 'CREATED_TIMESTAMP' | 'LAST_MESSAGE_TIMESTAMP';

/** A default channel TTL that maps directly to Chime's `ExpirationSettings`.
 *  `days` is 1–5475 (Chime's accepted range). */
export interface ChannelExpiration {
  days: number;
  criterion: ExpirationCriterion;
}

/** A child conversation's relation to its parent: see {@link ConversationTypeConfig.relation}. */
export type ConversationRelation = 'move' | 'thread';

/** The relation a type declares, `move` where it declares none. */
export function relationOf(typeKey: string | undefined): ConversationRelation {
  return (typeKey && CONVERSATION_TYPES[typeKey]?.relation) || 'move';
}

export interface ConversationTypeConfig {
  /**
   * The classifications a conversation of this type MAY carry - a CHECK, never a value the creator reads.
   * The classification is an INPUT at creation (a person's own clearance, or the conversation an event
   * concerned) and is the only axis IAM evaluates, via the channel's `classification` tag. ABSENT means
   * any conversational classification the deployment declares, which is what an ordinary conversation is.
   * Closed means the set of values is fixed by the deployment's declaration, not that they are ranked.
   */
  classifications?: Classification[];
  /** Where this type's people come from, enforced. Absent ⇒ manual. See {@link MembershipSource}. */
  membershipSource?: MembershipSource;
  /**
   * Whether the USER-FACING live drift flow (lib/live-drift-flow.ts) runs for
   * conversations of this type. Drift is conversation-level, so its on/off is a
   * property of the conversation type — NOT of the user's clearance. (Requires
   * Aurora mode regardless; this gate is layered on top of the Aurora hookup.)
   */
  driftEnabled: boolean;
  /**
   * HOW A CONVERSATION OF THIS TYPE RELATES TO THE ONE IT WAS OPENED FROM (DESIGN-WORKFLOWS-AND-TASKS section 6).
   * `move` (absent): the subject left the parent, and the two share nothing but their links; drift and a new support
   * case. `thread`: the child works part of the parent's subject, so the parent lists it, and a turn in either reads
   * the other's latest summary where every person reading it is a member of both.
   */
  relation?: ConversationRelation;
  /**
   * WHICH message flow a conversation of this type associates - the Amazon Chime SDK channel flow that
   * makes the conversation addressable: `@assistant` and `@all` routing, marker stripping, and the
   * placeholder correlation map.
   *
   * A KEY, NOT AN ARN. The ARN is minted per deployment and already published to SSM; a config file that
   * held one would be a second place for it to be wrong. The key selects among the flows a deployment
   * publishes, and {@link DEFAULT_MESSAGE_FLOW} is the one every shipped type names today.
   *
   * WHY THE TYPE OWNS IT AND NOT THE CREATION PATH. Whether a conversation can be addressed at all is the
   * most basic functional fact about it, and today no creator reads this field: each of the five
   * CONVERSATION creators resolves the flow ARN from one unkeyed SSM parameter and associates it, so the
   * answer is uniform by coincidence rather than by declaration. The sixth `CreateChannel` site is the
   * admin notification channel, which associates none and is not a conversation of a type.
   *
   * That uniformity is a property of six code paths wearing the costume of a property of a conversation.
   * Six creators each deciding the same thing separately is six chances to decide it differently, and the
   * ordering requirement - associate before the first member - is already documented identically in four of
   * them. It belongs to the type because the type is the composition root, and it is another reason one
   * creator has to own creation.
   *
   * IT IS A SELECTOR RATHER THAN A SWITCH, deliberately. There is no value meaning "no flow": a
   * conversation nobody can address is broken rather than configured, so the type says WHICH flow and
   * never WHETHER. Every type naming the same flow today is the expected state, not a redundancy - the
   * dimension exists so a type can carry different routing later without a creator learning about it.
   */
  messageFlow?: MessageFlowKey;

  // ── Forward-compat dimension seams (OPTIONAL, not yet consumed) ───────────
  // Each has a safe default when absent (see docs/SPEC-CONVERSATION-TYPES.md §5).
  // Present so adding a use case (engagement / support / service / triage)
  // never requires a schema change or a handler `switch` — only config.

  /** What initiates this conversation. Default `'user'`. */
  initiation?: Initiation;
  /**
   * A LEAF OPENS NOTHING (DESIGN-PROCESSES O32): a conversation of this type is opened only by a workflow's `open` step, which
   * may be the run of a conversation another one opened (one level below a child), and its own workflows open no
   * conversation. The validator refuses an `open` step, an `open_conversation` proposal and a send `in: opened` in a leaf's
   * workflows, and the router (for an `open` step) and the typed creator (for every open: a step, a proposal, an event
   * opener) refuse an open asked from a leaf, of a type that is not a leaf from a child, and of anything from a grandchild
   * (`openIsNestedBy`), so no chain grows past one leaf below a child.
   */
  leaf?: boolean;
  /**
   * OPENED BY ANOTHER TYPE'S WORKFLOW, NEVER BY AN EVENT OF ITS OWN: an `open` step in a workflow of one of the types in `from` opens
   * it (as a team's triage opens the team's incident), and where `watches` names a kind, that step records a key of the kind on it
   * (`open.watches`), through which later events reach it. Unlike a leaf it may open a conversation of its own (an incident's
   * customer messaging). The validator holds an `open` step of it to a workflow of a `from` type, recording a key where `watches`
   * is declared; a type with no event opener and no such declaration is opened by nothing, so no workflow runs in it.
   */
  openedByWorkflow?: { from: string[]; watches?: string };
  /**
   * AN EVENT OPENS IT ABOUT SOMETHING OUTSIDE THE DEPLOYMENT'S CONVERSATIONS (a service visit, a ticket), so it concerns no
   * other conversation and has no parent: its openers need no `concernedChannelArn`, and the creator links it to none.
   * Only a type an event opens (`openedBy`) declares it. Absent: a type a non-system initiation opens concerns one.
   */
  standalone?: boolean;
  /**
   * THE EVENTS THAT OPEN A CONVERSATION OF THIS TYPE (ADR-053 Phase 1), each one EventBridge rule targeting
   * the typed-conversation creator of the classification it resolves to. Absent: no event opens it. Only a
   * type an event or the platform opens may declare one, and no entry can name a classification for the
   * event to carry. See {@link EventOpener} (`lib/config/event-openers.ts`).
   */
  openedBy?: EventOpener[];
  /**
   * THE PATTERN THAT NAMES THIS TYPE'S STANDING CONVERSATIONS (DESIGN-EVENT-TARGETS 11.2): an event a trigger attaches for this
   * type runs in the conversation the pattern names for it, which is created on its first event. Literal parts and
   * `{key}` (the key the trigger reads from the event) or `{resource}` (the last segment of the event's first resource), for
   * example `ticket:{key}` for one conversation per ticket. The conversation's id is derived from the pattern under its own
   * namespace (`patternChannelId`), never chosen by it. Only a type the platform opens (`initiation: 'system'`) declares one,
   * and such a type has no single team room. See {@link conversationPatternErrors}.
   */
  conversationPattern?: string;
  /**
   * THE NAME A CONVERSATION OF THIS TYPE IS CREATED WITH, as a template in the `{{field}}` form over what opened it
   * ({@link CONVERSATION_NAME_FIELDS}): `{{label}}`, `{{summary}}`, `{{alarm}}`, `{{service}}` and `{{date}}`. It is the
   * builder's own text, in the builder's language, and it comes before the platform's default for the kind of room
   * (the `conversation-name` message template, `lambda/src/lib/conversation-name.ts`). A template that names a field
   * the opening does not carry is passed over, so the next name in that order answers. Absent: the platform's default.
   * A person's own conversation (`general`) declares none: it opens with the placeholder and is named from its first
   * message.
   */
  name?: string;
  /** Default agent handle(s) to enroll. Absent ⇒ the per-classification AppInstanceBot. */
  defaultAgents?: string[];
  /**
   * ASSISTANTS ENROLLED WHERE THE DEPLOYMENT DECLARES THEM: each is added to a room of the type when the classification has a
   * live assistant of that handle, and passed over when the deployment declares none, so the type works on a deployment
   * without them. A `defaultAgents` assistant is required; one here is not.
   */
  optionalAgents?: string[];
  /**
   * THE ASSISTANT ROLE THAT OWNS THIS TYPE'S EVENT WORKFLOWS (ADR-061 decision 2): every event in a room of this type runs
   * the workflows on that role's assistant's served version, and posts as it (`lib/workflow-owner.ts`), while the primary
   * keeps orchestrating the room. Absent: the room's primary owns them.
   */
  workflowOwner?: { assistantRole: string };
  /**
   * THE PLATFORM EXIT "GET ME A PERSON" (WT28) for this type: the participant role, sourced from a membership group, whose
   * admitted holders the `/person` command adds to the conversation (`AddStep`, WT127). Declared on the type, never on an
   * assistant's version, and acted on by the router before any version is read, so no version can remove it.
   */
  escalation?: { role: string };
  /**
   * MANUAL STAGES (`/<stage>`): commands one participant role's holder sends as the whole message, each putting one declared
   * event about the subject the conversation watches, on the deployment's own bus, as a tracker would. Absent: the type takes
   * none. Read by the router (`sendManualStage`) and by the stack that grants the put (`putManualStageStatements`).
   */
  manualStages?: ManualStagesDeclaration;
  /** Transports available to this type. Absent ⇒ `['chat']`. */
  commsChannels?: CommsChannel[];
  /**
   * WHAT A PERSON SAYS ELSEWHERE THAT REACHES THIS CONVERSATION (tenet D1): each transport listed here is posted by the
   * classification's relay (the transcriber), attributed to the member in metadata (`lambda/src/lib/relayed-message.ts`). The list
   * is what the type MAY relay: a conversation of it relays the listed transports the deployment carries (`carriedRelaysOf`), is
   * created with the relay as a member only where that is any, and a deployment that carries none adds no relay anywhere.
   * `email`: a reply by email to a notice about the conversation, carried with `replyDomain`. `sms` and `call`: a text and a call's
   * lines through the routes and legs the conversation watches (DESIGN-TELEPHONY), carried with a twilio connector. Absent ⇒ none.
   */
  relays?: ReadonlyArray<RelayVia>;
  /** Feature toggles beyond drift. */
  capabilities?: Capabilities;
  /**
   * A MEETING'S OWN CONVERSATION (SPEC-ASSISTANT-MEETINGS FR27, FR43): present only on a type a meeting is held in. Every
   * meeting runs in a conversation of such a type, opened from the conversation it was started in, and these are what
   * that meeting allows. Absent: the type holds no meeting of its own.
   */
  meeting?: MeetingSettings;
  /**
   * A MEETING'S TRANSCRIPT CONVERSATION (DESIGN-ASSISTANT-MEETINGS C.9.1): opened by the platform from a meeting conversation,
   * one per meeting conversation, its members that conversation's. Its type tag is what the classification's transcriber is
   * granted to post into, and nothing else. Absent: the type is not a transcript.
   */
  meetingTranscript?: true;
  /** Who participates + how non-creator humans are resolved/admitted. */
  participants?: ParticipantPolicy;
  /** External vendor systems this type may use (broad per-vendor connectors). */
  connectors?: ConnectorRef[];
  /** How a departed member appears in history: hard-`delete` (ARN stops resolving →
   *  render a placeholder) vs `deactivate` (keep the AppInstanceUser, flag it). Decided
   *  per type (SPEC-CREDENTIAL-EXCHANGE §6a / SPEC-ACCESS-AND-CONTROLS-AUDITING). Absent ⇒
   *  the deployer default (hard-delete). */
  offboardMode?: 'delete' | 'deactivate';
  /**
   * Default channel TTL for this type — maps directly to Chime `ExpirationSettings`.
   * Retention toggle 2 (docs/SPEC-ACCESS-AND-CONTROLS-AUDITING.md §4c): create-conversation
   * applies this when the request doesn't override it (toggle 3); absent ⇒ the conversation
   * never expires. This is whole-channel deletion (how long the conversation stays stored in
   * the SDK), NOT message trimming.
   */
  expiration?: ChannelExpiration;
  /**
   * Schema version stamped on a channel's policy snapshot at creation. Bump only
   * for ADDITIVE changes; lets an old channel read by new code default missing
   * fields and a new channel read by old code ignore unknown ones (no
   * retroactive behavior change ⇒ no backwards-compat break).
   */
  metadataSchemaVersion?: number;
  /**
   * HOW A VISITOR IN A CONVERSATION OF THIS TYPE BECOMES A PERSON (T2, PLAN §16.6). Absent: they do not.
   *
   *   `bind` (path A, P-11): the visitor signs in while their guest session is live, and one call
   *     presenting both makes the guest AppInstanceUser the account (`lambda/src/lib/guest-bind.ts`).
   *     Refused when the signing-in subject already has an `Identities` row: that is path B.
   *   `claim` (path B, P-12): the visitor registers, and a signed-in account redeems the registration's
   *     single-use claim token (`lambda/src/guest-upgrade.ts`).
   *
   * Both are declared on the shipped `guest-visitor` type: which one applies is whether the account
   * already exists, which only the sign-in can say. Where a visit becomes a new person, the person's record
   * names the visit and the visitor assistant's `visit-became-person` workflow hands the onboarding off into
   * the person's own conversation (DESIGN-PROCESSES section 14.2). `into` names the person's own type a claim's
   * account is admitted at: its one classification is the clearance a claim requires and the account pool a
   * claim link makes an account in.
   */
  upgrade?: { paths: ReadonlyArray<'bind' | 'claim'>; into?: ConversationTypeKey };
  /**
   * WHETHER A MEMBER MAY INVITE SOMEBODY NEW INTO A CONVERSATION OF THIS TYPE, AND HOW THE INVITATION IS
   * REDEEMED (M-10, T2). Absent: nobody is invited into it. See {@link InvitationPolicy}.
   */
  invitations?: InvitationPolicy;
  /**
   * THE ISSUERS A CONVERSATION OF THIS TYPE ADMITS (T1, FR23): registry ids (`lib/config/issuers.ts`). Absent:
   * every issuer whose people the classification admits.
   *
   * A NARROWING, NEVER A GRANT. Access is the classification, which IAM evaluates against the classifications
   * a person's issuer maps them to; this is the application-layer second check (tenet D3) for what a
   * classification cannot express: two issuers mapped to one classification where this experience admits
   * only one of them. The creator and every add-member path apply it AFTER the clearance check, so it can
   * only refuse somebody the classification already admits; a refused issuer is a settled state, never added
   * (`typeAdmitsIssuers`). A person signed in through several issuers is admitted when any of them is listed.
   */
  admitsIssuers?: string[];
}

/** How an invitation is redeemed (M-10). */
export type RedemptionMode = 'sign-in' | 'link';

/**
 * A TYPE'S INVITATIONS (M-10, T2). An invitation names its invitee by an AppInstanceUser minted for it at
 * invite time, which is added as a member and reaches nothing until the invitation is redeemed
 * (`lambda/src/invitations.ts`). Each invitation is redeemed in one mode, the type's `default` unless the
 * inviter names another the type declares:
 *
 *   `sign-in`: a signed-in session with no account yet redeems it, and that sign-in becomes the invitee's
 *     (the exchange binds it, `lambda/src/lib/invitation-redemption.ts`). An account that already exists is
 *     refused (`wrong_account`): it is added by sharing, never by binding.
 *   `link`: the landing page's Join redeems it with no sign-in, and the exchange vends a one-conversation
 *     session pinned to the invitee for at most 15 minutes, through the `invitation-link` issuer. Only at a
 *     classification in `linkClassifications` and in that issuer's declared set; a deployment that declares no
 *     `invitation-link` issuer redeems no link.
 *
 * A type whose people come from a membership source declares none: the reconcile would remove an invitee.
 */
export interface InvitationPolicy {
  /** The modes an invitation of this type may be redeemed in. */
  modes: ReadonlyArray<RedemptionMode>;
  /** The mode an invitation is redeemed in when the inviter names none. One of `modes`. */
  default: RedemptionMode;
  /** The classifications a `link` invitation of this type may be redeemed at. Required with `link`. */
  linkClassifications?: Classification[];
  /** How long an invitation is redeemable, in days. Default 7. */
  expiresInDays?: number;
}

/**
 * The fields a type's `name` may insert, each what the opening carries: the event's label, its one-line summary, the
 * CloudWatch alarm the room watches and the service that alarm is about, and the date the room opened (ISO, so it reads
 * the same in every language).
 */
export const CONVERSATION_NAME_FIELDS = ['label', 'summary', 'alarm', 'service', 'date'] as const;
export type ConversationNameField = (typeof CONVERSATION_NAME_FIELDS)[number];

/** What is wrong with each declared `name`: a field it inserts that no opening carries. Empty when every one is valid. */
export function conversationNameErrors(types: Readonly<Record<string, Pick<ConversationTypeConfig, 'name'>>>): string[] {
  const errors: string[] = [];
  for (const [typeKey, type] of Object.entries(types)) {
    if (type.name === undefined) continue;
    if (!type.name.trim()) {
      errors.push(`conversation type "${typeKey}" declares an empty name`);
      continue;
    }
    for (const [, field] of type.name.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) {
      if (!(CONVERSATION_NAME_FIELDS as readonly string[]).includes(field)) {
        errors.push(`conversation type "${typeKey}" names "{{${field}}}", which no opening carries (${CONVERSATION_NAME_FIELDS.join(', ')})`);
      }
    }
  }
  return errors;
}

/** How long an invitation is redeemable when its type says nothing. */
export const DEFAULT_INVITATION_DAYS = 7;
/** The most a type may declare: an invitation is a credential, and a credential is short-lived. */
export const MAX_INVITATION_DAYS = 30;

/**
 * The conversation types this process runs: the core types the platform ships, declared below, and the types the deployment
 * declares (`conversationTypes` in deploy.config.json), installed beside them by {@link installDeploymentConversationTypes}.
 * A type key is never a classification value, so a conversation's classification and its type are always two separate facts
 * and every call site reads unambiguously. To turn drift off for a type, add default agents, or change retention, edit its
 * declaration - no handler change. Keys are matched against the conversation's stamped type (see {@link resolveConversationTypeKey}).
 */
export const CONVERSATION_TYPES: Record<ConversationTypeKey, ConversationTypeConfig> = {
  // ── AN ORDINARY CONVERSATION, AT WHATEVER CLASSIFICATION IT WAS OPENED AT ─────────────────────────
  //
  // Every conversation a person opens, and every one a drift split spawns from it. No `classifications`
  // list: the classification is the creator's INPUT (the opener's own clearance, or the conversation it
  // split from), and the creator separately refuses an admin-plane one. Membership is MANUAL - it declares
  // no source - so the opener is a member and everybody else is added by a person. This one entry replaces the three that used to
  // be named after the classifications, which made `premium` mean a classification and a type at once.
  //
  // Retention: the platform maximum, counted from the last message, so an idle or archived conversation
  // ages out and an active one does not - the "eventual hard delete" ADR-017 composes with.
  //
  // Invitations: a member may invite somebody new. Redeemed by signing in unless the inviter asks for a
  // link, which a deployment's `invitation-link` issuer admits at `basic` and `standard` alone: a link
  // session is a person nobody signed in, so it never reaches the more sensitive classifications.
  general: {
    // A reply by email to a notice about the conversation is posted by the relay, attributed to the person.
    relays: ['email'],
    driftEnabled: true,
    messageFlow: DEFAULT_MESSAGE_FLOW,
    expiration: { days: MAX_CONVERSATION_TTL_DAYS, criterion: 'LAST_MESSAGE_TIMESTAMP' },
    invitations: { modes: ['sign-in', 'link'], default: 'sign-in', linkClassifications: ['basic', 'standard'], expiresInDays: DEFAULT_INVITATION_DAYS },
  },

  // ── A CONVERSATION OPENED BECAUSE SOMETHING HAPPENED ─────────────────────────────────────────────
  //
  // `ops` is a conversation opened because something happened - an alert, an event - rather than
  // because a person opened it, and it adds a SECOND assistant alongside the classification's primary.
  // That is the whole reason the type dimension exists (ADR-053).
  //
  // WHAT EACH FIELD IS DOING HERE, because most of them are the type earning its keep:
  //
  //   `classifications: ['premium']` is the ONE classification a conversation of this type may carry. It
  //     is a CHECK rather than a value to be read: the creator is given the classification by its caller
  //     and refuses one this type does not allow (`classificationAllowedForType`). Its second assistant
  //     exists only at premium, so no other value could add it.
  //   `membershipSource: { group: 'ops' }` makes the room the operations group's: its members are added
  //     at creation and kept in sync afterwards, so someone who joins the rotation is added to the open
  //     ops rooms and someone who leaves it is removed. Not the people of the conversation the event
  //     concerned - an incident is the operations team's, whoever happened to be in the room it affected.
  //   `driftEnabled: false` because an ops conversation is already about one subject: the event that
  //     opened it. Offering to split it is offering to split the thing it was opened for. This is also
  //     the dimension that proves the type is not inert - drift is ON for `general`, so a conversation
  //     that lost its stamp would drift.
  //   `defaultAgents` names BOTH assistants, so the type states its whole roster instead of "the primary,
  //     plus". The primary is a member by creation, so adding it is a no-op - and a type whose roster
  //     reads as one name would be a type that silently depends on which principal created the room.
  //   The room's primary stays the classification's (the Advisor): in a group conversation a message that names
  //     nobody is people talking to people, so the ops assistant is reached by mention whoever the primary is,
  //     and the primary only answers `@all` and says the room's notices. The Advisor hands ops work to the ops
  //     assistant as any roommate does.
  //   `workflowOwner: { assistantRole: 'ops' }` makes the ops assistant's version the one the room's
  //     events run (the opening, an alarm, an incident), and they post as it, whoever the primary is.
  //   `expiration` is 30 days rather than the platform's 90. An alert conversation is disposable and
  //     data minimization is the direction; the deployment's own limit
  //     ({@link MAX_CONVERSATION_TTL_DAYS}) still bounds it above.
  //
  // ITS ASSISTANT ONLY EXISTS ON A DEPLOYMENT THAT DECLARES IT. `ops-premium` is built where the
  // deployment names it in `profiles`; without that there is no Amazon Lex bot and no assignment record, so
  // the resolver finds nothing and creation is REFUSED rather than producing a conversation with one
  // assistant in it. That refusal is the intended behavior and it is why declaring the role is a
  // precondition of using this type rather than a detail of deploying it.
  ops: {
    // A reply by email to a notice about the conversation is posted by the relay, attributed to the person.
    relays: ['email'],
    classifications: ['premium'],
    membershipSource: { group: 'ops' },
    driftEnabled: false,
    // AN INCIDENT WORKS PART OF ITS TEAM ROOM'S SUBJECT, so the team room lists it and reads how it is going.
    relation: 'thread',
    messageFlow: DEFAULT_MESSAGE_FLOW,
    defaultAgents: ['advisor', 'ops-premium'],
    workflowOwner: { assistantRole: 'ops' },
    initiation: 'alert',
    // OPENED BY THE PLATFORM'S OWN OPS EVENT, on the default bus, for this deployment's instance only
    // (`scripts/send-ops-event.mjs` puts one). Its fields are where the event carries the person, the label,
    // the summary and the concerned conversation. A CloudWatch alarm or a vendor's partner bus is declared
    // the same way, as another entry with its own paths and fixed values (`lib/config/event-openers.ts`).
    openedBy: [{ source: OPS_EVENT_SOURCE, detailType: OPS_INCIDENT_OPENED, matchInstance: true, fields: { ...PLATFORM_EVENT_FIELDS }, watches: { kind: 'ops-incident', path: '$.detail.incidentId' } }],
    expiration: { days: 30, criterion: 'LAST_MESSAGE_TIMESTAMP' },
    // THE ROOM'S SHAPE (DESIGN-CONVERSATION-TYPES section 6.1): the person the opening event names leads it, and every
    // other member responds. The lead is a moderator; as the person the room was opened for they already are one by
    // creation, so the conferral records nothing of its own here. `responder` names nobody by a source: it is the
    // default, held by each member no source names, read over the live roster.
    participants: {
      participantRoles: {
        lead: { from: [{ event: 'forPerson' }], holders: 'one', confers: { moderator: true } },
        // WHO IS ON CALL IS THE IDENTITY PROVIDER'S GROUP, so a rotation is a group change and the room follows it. They lead an
        // incident a workflow opens (`open.for: { typeRole }`) and are the one who works with the ops assistant.
        'on-call:ops': { from: [{ group: 'ops-on-call' }], holders: 'one', confers: { moderator: true } },
        // THE SECONDARY ON-CALL, the identity provider's `ops-secondary` group, as the on-call is: a host of the room's meetings.
        'secondary:ops': { from: [{ group: 'ops-secondary' }], holders: 'one', confers: { moderator: true } },
        // EVERY OTHER MEMBER RESPONDS, and a person a connector fact's record admitted as an assignee is added as one by a workflow's
        // add step (ADR-069 decision 9), admitted against the classification first. A fact source confers nothing.
        responder: { from: [{ fact: true }] },
      },
      defaultRole: 'responder',
      // Every holder of these hosts the room's meetings: the incident's lead, the on-call and the secondary on-call.
      meetingHost: ['lead', 'on-call:ops', 'secondary:ops'],
      // The room's own people speak in its meetings; a person added to the meeting alone (an account's team) joins muted.
      meetingSpeakers: ['lead', 'on-call:ops', 'secondary:ops', 'responder'],
    },
  },

  // ── THE OPERATIONS TEAM'S STANDING CONVERSATION ──────────────────────────────────────────────────
  //
  // Where the operations group works day to day, and the conversation an `ops` event usually concerns.
  // Opened once by the platform (`initiation: 'system'`, through the same creator an event uses, with no
  // conversation concerned), and its people are the `ops` group, kept in sync exactly as an `ops` room's
  // are. Drift stays on: a team room carries many subjects, which is what drift is for. Where the deployment declares the
  // ops assistant it is a member and owns the room's workflows (an incident an event starts here is the ops assistant's),
  // as in an `ops` room; where it declares none, the room has the classification's primary, which owns them
  // (`workflow-owner.ts`), so the team room and its triggers work on every deployment that serves the type.
  'ops-team': {
    // A reply by email to a notice about the conversation is posted by the relay, attributed to the person.
    relays: ['email'],
    // ONE STANDING CONVERSATION PER CLASSIFICATION, so its name is the type's own rather than an event's.
    name: 'Ops Team Main',
    classifications: ['premium'],
    membershipSource: { group: 'ops' },
    driftEnabled: true,
    messageFlow: DEFAULT_MESSAGE_FLOW,
    defaultAgents: ['advisor'],
    optionalAgents: ['ops-premium'],
    workflowOwner: { assistantRole: 'ops' },
    initiation: 'system',
    // Its lead is the on-call, as an incident's is, so the room needs nobody named to open it.
    participants: {
      participantRoles: {
        'on-call:ops': { from: [{ group: 'ops-on-call' }], holders: 'one', confers: { moderator: true } },
        'secondary:ops': { from: [{ group: 'ops-secondary' }], holders: 'one', confers: { moderator: true } },
      },
      // The on-call and the secondary on-call host the team room's meetings.
      meetingHost: ['on-call:ops', 'secondary:ops'],
    },
    expiration: { days: MAX_CONVERSATION_TTL_DAYS, criterion: 'LAST_MESSAGE_TIMESTAMP' },
  },

  // ── AN INCIDENT'S CUSTOMER MESSAGING (DESIGN-PROCESSES O26 to O33) ─────────────────────────────────
  //
  // Opened by an incident's run once customer impact is confirmed on a card, beside the incident and never in its way: the
  // account team drafts and approves its customer notices here with Advisor, and the platform sends none of them.
  //
  //   `leaf: true` lets an incident (itself a child of its team conversation) open it, and keeps it from opening anything.
  //   `membershipSource: { group: 'account-management' }` makes it the account team's: its people are the group that owns
  //     customer accounts (the CSMs), kept in sync as an ops room's are with `ops`.
  //   `lead:accounts`, the one holder of the `account-team-lead` group, leads it and approves each notice on its card. The
  //     lead is also in `account-management`, or the creator refuses a room the reconcile would remove them from.
  //   `defaultAgents` names Advisor, who drafts the notices, and the ops assistant, whose version owns the incident's process
  //     and so the workflow this conversation runs (`workflowOwner`): its cards and its notices to the incident are its posts.
  //   `relation: 'thread'`: it works part of its incident's subject, so the incident lists it.
  //   `expiration` is an incident's 30 days.
  'customer-messaging': {
    // A reply by email to a notice about the conversation is posted by the relay, attributed to the person.
    relays: ['email'],
    classifications: ['premium'],
    membershipSource: { group: 'account-management' },
    driftEnabled: false,
    relation: 'thread',
    messageFlow: DEFAULT_MESSAGE_FLOW,
    defaultAgents: ['advisor', 'ops-premium'],
    workflowOwner: { assistantRole: 'ops' },
    initiation: 'alert',
    leaf: true,
    expiration: { days: 30, criterion: 'LAST_MESSAGE_TIMESTAMP' },
    participants: {
      participantRoles: {
        'lead:accounts': { from: [{ group: 'account-team-lead' }], holders: 'one', confers: { moderator: true } },
        responder: { from: [] },
      },
      defaultRole: 'responder',
    },
  },

  // ── AN ANONYMOUS VISITOR'S CONVERSATION (A7, L17) ────────────────────────────────────────────────
  //
  // Opened by guest start (`lambda/src/guest-session.ts`) for the visitor it mints, at the guest
  // classification and no other, and never by a person through `/create-conversation`. The visitor is a
  // member and never a moderator, and nobody else is added: membership is the guest-session credential's
  // second layer, so the visitor reaches this conversation and no other.
  //
  //   `capabilities` turns off what a guest may not do in it (L17): attachments, sharing and tasks. What
  //     holds that today is the guest's reach rather than this field: the edge admits a guest token on the
  //     credential exchange and the registration alone (`GUEST_ROUTES`), so the upload, share and task routes refuse it, and the
  //     guest-session role grants no S3 and no task write. The field is the type's statement of it.
  //   `expiration` is two days from the last message, so a visitor who comes back the next day finds their
  //     conversation, and an abandoned visit leaves nothing behind for long. The AppInstanceUser it was minted for
  //     expires `GUEST_LIFETIME_DAYS` after its creation, never sooner than this window (`issuers.ts`).
  //   `driftEnabled: false`: a visitor's one conversation is the only one they have, so there is nowhere
  //     to split a subject off to.
  'guest-visitor': {
    classifications: ['guest'],
    driftEnabled: false,
    messageFlow: DEFAULT_MESSAGE_FLOW,
    initiation: 'user',
    capabilities: { tasks: false, attachments: false, sharing: false, battle: false },
    expiration: { days: 2, criterion: 'LAST_MESSAGE_TIMESTAMP' },
    // T2: a visitor without an account binds (path A); one with an account claims (path B), admitted at the
    // customer's own conversation's classification. The sample in the plan names path B alone; both are declared so a visitor
    // is never told to make a second account or refused for having one.
    upgrade: { paths: ['bind', 'claim'], into: 'customer-engagement' },
  },

  // ── A CUSTOMER'S OWN CONVERSATION (DESIGN-PROCESSES section 14) ──────────────────────────────────
  //
  // The one conversation a customer has, a person's own (`main:{person}`): opened by the system when a hand-off or
  // event lands in it, never through `/create-conversation`. A visit that became a new person continues here: the
  // visitor assistant's `visit-became-person` workflow hands the onboarding off into it, and the person's record names
  // the visit, which is the only relation between the two (D13): the funnel joins them by it and erasure follows it
  // (`lib/offboarding.ts`).
  //
  //   `classifications: ['customer']`: the outside audience path B targets.
  //   `capabilities` keeps a customer's room to chat, as a visitor's is: attachments, sharing and tasks
  //     are the deployment's own people's tools.
  //   `expiration` is the platform maximum from the last message, like an ordinary conversation.
  'customer-engagement': {
    // A reply by email to a notice about the conversation is posted by the relay, attributed to the person.
    relays: ['email'],
    classifications: ['customer'],
    driftEnabled: false,
    messageFlow: DEFAULT_MESSAGE_FLOW,
    initiation: 'system',
    conversationPattern: 'main:{person}',
    capabilities: { tasks: false, attachments: false, sharing: false, battle: false },
    expiration: { days: MAX_CONVERSATION_TTL_DAYS, criterion: 'LAST_MESSAGE_TIMESTAMP' },
  },

  // ── A MEETING'S OWN CONVERSATION (SPEC-ASSISTANT-MEETINGS FR27, DESIGN-ASSISTANT-MEETINGS C.7) ──────────────────
  //
  // Every meeting runs in a conversation of its own, opened when the meeting starts, at the classification of the
  // conversation it was started from, which it takes from that conversation's tag. Its chat is the meeting's chat, and
  // its membership is who may join: the person who started it, then whoever joins. It holds none of the parent's history,
  // and its people get nothing in the parent. The parent is told of the meeting by its cards, which link here.
  //
  //   No `classifications`: a meeting is held at whatever classification it was started at.
  //   `relation: 'thread'`: it carries on part of its room's subject, so it is listed on the room's row and a room turn
  //     reads its latest summary and its transcript as grounding, under the membership rule every `thread` child is read
  //     under (DESIGN-WORKFLOWS-AND-TASKS section 6, rule 5).
  //   `initiation: 'system'`: the platform opens it, for the person who started the meeting or for nobody when a
  //     workflow did.
  //   `driftEnabled: false`: a meeting is one subject already.
  //   `meeting.parentMembersJoin`: a member of the conversation it was started from may join, and is added here alone.
  //   `capabilities.sharing: false`: a person enters a meeting by its admission rule alone (a member of its room, or one a
  //     host or moderator confirmed, FR42, FR43, FR53), never by a member's share. What its room's type turns off is off
  //     here too (`lib/type-capability.ts`).
  meeting: {
    // A reply by email to a notice about the conversation is posted by the relay, attributed to the person.
    relays: ['email'],
    driftEnabled: false,
    capabilities: { sharing: false },
    messageFlow: DEFAULT_MESSAGE_FLOW,
    initiation: 'system',
    meeting: { parentMembersJoin: true, addedPeople: true },
    relation: 'thread',
    expiration: { days: MAX_CONVERSATION_TTL_DAYS, criterion: 'LAST_MESSAGE_TIMESTAMP' },
  },
  // ── A MEETING'S TRANSCRIPT (DESIGN-ASSISTANT-MEETINGS C.9.1) ───────────────────────────────────
  // Each speaker's turn is a message the classification's transcriber posts, attributed to its speaker in metadata. Opened
  // by the creator from a meeting conversation the first time its recorded meeting keeps a line, at that conversation's
  // classification, and linked to it as a `thread` child; its members are the meeting conversation's, kept equal on every
  // admit, add and revocation.
  //   `meetingTranscript`: the type tag (`conversationType`) the transcriber's grant requires, beside the classification.
  //   `capabilities.sharing: false`: a person reads a transcript by being in the meeting, never by a member's share.
  'meeting-transcript': {
    driftEnabled: false,
    capabilities: { sharing: false },
    messageFlow: DEFAULT_MESSAGE_FLOW,
    initiation: 'system',
    meetingTranscript: true,
    relation: 'thread',
    expiration: { days: MAX_CONVERSATION_TTL_DAYS, criterion: 'LAST_MESSAGE_TIMESTAMP' },
  },
};

/**
 * A TYPE'S MANUAL STAGES: what its `role`'s holder may send as `/<stage>`, and the one event each puts.
 *
 *   `role`: the participant role whose holder alone sends them, declared on the type.
 *   `kind`: the watched kind the subject is named by; the conversation's row lists exactly one `<kind>#<id>` key, which an
 *     opener of the type watches.
 *   `eventBus` and `source`: the own bus (`ae:<key>`) and the source the event is put with: the bus an opener of the type names,
 *     carrying that source.
 *   `stages`: each stage's command name (`arrived` is sent as `/arrived`) and the detail type it puts, either alone or as
 *     `{ detailType, label }`, where `label` is the deployment's own words on the stage's button; the chat client shows the
 *     command where a stage declares none.
 */
export interface ManualStagesDeclaration {
  role: string;
  kind: string;
  eventBus: string;
  source: string;
  stages: Readonly<Record<string, string | ManualStage>>;
}

/** One manual stage: the detail type it puts and, optionally, the words on its button. */
export interface ManualStage {
  detailType: string;
  label?: string;
}

/** A manual stage's label: one line of at most this many characters, so the display hint stays inside the channel's Metadata. */
export const MANUAL_STAGE_LABEL_MAX = 24;

/** The detail type a declared stage puts. */
export function manualStageDetailType(stage: string | ManualStage | undefined): string | undefined {
  return typeof stage === 'string' ? stage : stage?.detailType;
}

/** The words a declared stage's button carries, or undefined where it declares none. */
export function manualStageLabel(stage: string | ManualStage | undefined): string | undefined {
  return stage && typeof stage === 'object' && typeof stage.label === 'string' ? stage.label : undefined;
}

/** Each declared stage's label by stage name, for the stages that declare one; empty where none does. */
export function manualStageLabels(declared: ManualStagesDeclaration | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(declared?.stages ?? {}).flatMap(([name, stage]) => {
    const label = manualStageLabel(stage);
    return label ? [[name, label]] : [];
  }));
}

/** A manual stage's name, sent as `/<name>`: lowercase letters and hyphens. */
export const MANUAL_STAGE_NAME = /^[a-z][a-z-]{0,23}$/;
/** The commands the platform reads itself, which no manual stage may take. */
export const PLATFORM_COMMANDS: readonly string[] = ['stop', 'person'];

/** The manual stages a conversation of this type takes, or undefined where it takes none. */
export function manualStagesOf(typeKey: string | undefined): ManualStagesDeclaration | undefined {
  return (typeKey && CONVERSATION_TYPES[typeKey]?.manualStages) || undefined;
}

/** Each type that takes manual stages and its declaration, over the types this process runs. */
export function typesWithManualStages(): Array<{ typeKey: string; manualStages: ManualStagesDeclaration }> {
  return Object.entries(CONVERSATION_TYPES)
    .filter(([, t]) => !!t.manualStages)
    .map(([typeKey, t]) => ({ typeKey, manualStages: t.manualStages! }));
}

/** The stage names any type this process runs declares, each sent as `/<name>`. */
export function manualStageNames(): string[] {
  return [...new Set(typesWithManualStages().flatMap((t) => Object.keys(t.manualStages.stages)))].sort();
}

/**
 * Each type whose `manualStages` is malformed: a role the type does not declare, a kind no opener of the type watches, a bus
 * and source no opener of the type names together, or a stage whose name is not a command or is one the platform reads.
 */
export function manualStagesErrors(types: Readonly<Record<string, ConversationTypeConfig>>): string[] {
  const errors: string[] = [];
  for (const [key, type] of Object.entries(types)) {
    const m = type.manualStages;
    if (!m) continue;
    const at = `"${key}": manualStages`;
    if (!type.participants?.participantRoles?.[m.role]) errors.push(`${at}.role "${m.role}" is not a participant role the type declares`);
    const watch = (type.openedBy ?? []).find((o) => o.watches?.kind === m.kind)?.watches;
    if (!watch) errors.push(`${at}.kind "${m.kind}" is not a kind an opener of the type watches`);
    else if (!/^\$\.detail\.[A-Za-z0-9_-]+$/.test(watch.path)) errors.push(`${at}.kind "${m.kind}" is read from ${watch.path}; a stage puts the id back at one field of $.detail`);
    if (!(type.openedBy ?? []).some((o) => o.eventBus === m.eventBus && o.source === m.source)) {
      errors.push(`${at} puts ${m.source} on ${m.eventBus}, which no opener of the type names together`);
    }
    if (!Object.keys(m.stages ?? {}).length) errors.push(`${at}.stages declares no stage`);
    for (const [name, stage] of Object.entries(m.stages ?? {})) {
      if (!MANUAL_STAGE_NAME.test(name)) errors.push(`${at}.stages.${name} is not a command name (${MANUAL_STAGE_NAME.source})`);
      else if (PLATFORM_COMMANDS.includes(name)) errors.push(`${at}.stages.${name} is a command the platform reads itself`);
      const detailType = manualStageDetailType(stage);
      if (typeof detailType !== 'string' || !detailType.trim()) errors.push(`${at}.stages.${name} names no detail type`);
      const label = stage && typeof stage === 'object' ? (stage as { label?: unknown }).label : undefined;
      if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > MANUAL_STAGE_LABEL_MAX || [...label].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))) {
        errors.push(`${at}.stages.${name}.label is one line of 1 to ${MANUAL_STAGE_LABEL_MAX} characters`);
      }
    }
  }
  return errors;
}

/** The types the platform ships, which a deployment's declared types never replace. */
export const CORE_CONVERSATION_TYPE_KEYS: readonly string[] = Object.freeze(Object.keys(CONVERSATION_TYPES));

/**
 * INSTALL THE DEPLOYMENT'S DECLARED TYPES (`conversationTypes` in deploy.config.json) beside the core types in
 * {@link CONVERSATION_TYPES}, replacing whatever was declared before, and the own buses their openers name. Called by the
 * profile registry when it installs the deployment's set (`useDeploymentProfiles`): in the CDK app from the declaration, and
 * in a deployed handler from the registry rows its classifications' stacks publish. Throws for a key that is a core type.
 */
export function installDeploymentConversationTypes(declared: Readonly<Record<string, ConversationTypeConfig>> | undefined): void {
  const collisions = Object.keys(declared ?? {}).filter((k) => CORE_CONVERSATION_TYPE_KEYS.includes(k));
  if (collisions.length) throw new Error(`conversationTypes: ${collisions.join(', ')} ${collisions.length > 1 ? 'are core types' : 'is a core type'}, which a deployment does not replace`);
  for (const key of Object.keys(CONVERSATION_TYPES)) {
    if (!CORE_CONVERSATION_TYPE_KEYS.includes(key)) delete CONVERSATION_TYPES[key];
  }
  for (const [key, config] of Object.entries(declared ?? {})) CONVERSATION_TYPES[key] = config;
  installOwnEventBuses(ownBusesOf(CONVERSATION_TYPES));
}

/** The deployment's declared types this process runs: every type in {@link CONVERSATION_TYPES} that is not a core type. */
export function deploymentConversationTypes(): Record<string, ConversationTypeConfig> {
  return Object.fromEntries(Object.entries(CONVERSATION_TYPES).filter(([k]) => !CORE_CONVERSATION_TYPE_KEYS.includes(k)));
}

/** The transports a conversation of this type may take relayed messages from (`relays`); empty where it takes none. */
export function relaysOf(typeKey: string | undefined): RelayVia[] {
  const declared = (typeKey && CONVERSATION_TYPES[typeKey]?.relays) || [];
  const known = knownRelayVias();
  return declared.filter((v) => known.includes(v));
}

/**
 * THE TRANSPORTS A CONVERSATION OF THIS TYPE TAKES RELAYED MESSAGES FROM IN THIS DEPLOYMENT: what the type may relay (`relaysOf`)
 * and the deployment carries (`RELAYED_TRANSPORTS`). Empty in a deployment that carries none, so its creator adds no relay.
 */
export function carriedRelaysOf(typeKey: string | undefined, env: Readonly<Record<string, string | undefined>> = process.env): RelayVia[] {
  const carried = carriedRelayVias(env);
  return relaysOf(typeKey).filter((v) => carried.includes(v));
}

/** Each type whose `relays` names a transport the relay does not carry, or a meeting transcript, which holds speech alone. */
export function relayDeclarationErrors(types: Record<string, ConversationTypeConfig>): string[] {
  const errors: string[] = [];
  for (const [key, config] of Object.entries(types)) {
    for (const v of config.relays ?? []) {
      if (!knownRelayVias().includes(v)) errors.push(`"${key}": relays names "${String(v)}", which is not one of ${knownRelayVias().join(', ')}`);
    }
    if (config.meetingTranscript && (config.relays ?? []).length) errors.push(`"${key}": a meeting transcript holds a meeting's speech alone and relays nothing`);
  }
  return errors;
}

/** The type a meeting's own conversation is opened as. */
export const MEETING_CONVERSATION_TYPE: ConversationTypeKey = 'meeting';

/** The type a meeting conversation's transcript conversation is opened as. */
export const MEETING_TRANSCRIPT_TYPE: ConversationTypeKey = 'meeting-transcript';

/** Whether a conversation of this type is a meeting's transcript. */
export function isMeetingTranscriptType(typeKey: string | undefined): boolean {
  return !!typeKey && CONVERSATION_TYPES[typeKey]?.meetingTranscript === true;
}

/** Whether a conversation of this type opens nothing (`leaf`), so a child's run may open one. */
export function isLeafType(typeKey: string | undefined): boolean {
  return !!typeKey && CONVERSATION_TYPES[typeKey]?.leaf === true;
}

/**
 * WHETHER A CONVERSATION OF THIS TYPE OPENS WITH A RUN (`conversation-opened`): an event opens it (`openedBy`), or a workflow's
 * `open` step does, as it opens a leaf and a type another type's workflow opens (`openedByWorkflow`), or it is a pattern type, one
 * conversation per value opened for the event or hand-off that names it (a person's own conversation, opened by the new-person hand-off).
 */
export function opensWithARun(typeKey: string | undefined): boolean {
  const config = typeKey ? CONVERSATION_TYPES[typeKey] : undefined;
  return !!config && ((config.openedBy ?? []).length > 0 || config.leaf === true || !!config.openedByWorkflow || isPatternType(typeKey));
}

/** What a meeting held in a conversation of this type allows, or null when the type holds no meeting of its own. */
export function meetingSettingsOf(typeKey: string | undefined): MeetingSettings | null {
  return (typeKey && CONVERSATION_TYPES[typeKey]?.meeting) || null;
}

/**
 * A TEAM ROOM TYPE: one the platform opens on its own and keeps as the one standing room per classification
 * (`team-<type>-<classification>`), where an AWS event's workflow runs. A meeting's conversation is opened by the
 * platform too, but from its parent, one per meeting, so it is not a team room.
 */
export function isTeamRoomType(typeKey: string | undefined): boolean {
  const config = typeKey ? CONVERSATION_TYPES[typeKey] : undefined;
  return !!config && config.initiation === 'system' && !config.meeting && !config.meetingTranscript && config.conversationPattern === undefined;
}

/** A type whose standing conversations a pattern names (`conversationPattern`), one per value the pattern resolves to. */
export function isPatternType(typeKey: string | undefined): boolean {
  const config = typeKey ? CONVERSATION_TYPES[typeKey] : undefined;
  return !!config && config.initiation === 'system' && !config.meeting && !config.meetingTranscript && typeof config.conversationPattern === 'string';
}

/** The tag a pattern conversation carries, naming its type (`pattern-room`); IAM bounds it to the declared pattern types. */
export const PATTERN_ROOM_TAG_KEY = 'pattern-room';

/**
 * THE CHANNEL TAG NAMING A CONVERSATION'S TYPE KEY, set at its creation and never changed. The context store's type
 * (`conversationType` on the row) decides policy; the one grant that reads this tag is a classification's transcriber's, which
 * posts only where it names `meeting-transcript` (`MeetingsStack`).
 */
export const CONVERSATION_TYPE_TAG = 'conversationType';

/** The watch kind a pattern trigger's rule is tagged with: its target is a pattern conversation, not a watched key's. */
export const PATTERN_WATCH_KIND = 'pattern';

/**
 * The variables a conversation pattern may name. `{person}` is the one person a connector fact admitted, accepted only where the
 * connector receiver's own record says it admitted that person (DESIGN-EVENT-TARGETS 11.2), so its trigger's source is the
 * receiver's (`ae.connector`).
 */
export const CONVERSATION_PATTERN_VARIABLES = ['key', 'resource', 'person'] as const;
/** The source whose facts carry a person or a conversation a consumer can verify: the connector receiver's. */
export const CONNECTOR_FACT_SOURCE = 'ae.connector';
/** Where a connector fact names the external record it is about: the one key a watch on a connector fact reads (ADR-069 decision 2). */
export const CONNECTOR_FACT_KEY_PATH = '$.detail.ref.recordId';
/** The watch kind of a trigger whose event names its conversation (DESIGN-EVENT-TARGETS 11.3), from a connector fact only. */
export const NAMED_WATCH_KIND = 'named';
/** The watch kind of a contact-center contact the platform started (DESIGN-AMAZON-CONNECT): its Connect contact id. */
export const CONTACT_CENTER_WATCH_KIND = 'contact-center-contact';
/**
 * THE KINDS OF KEY THE PLATFORM RECORDS ITSELF, not an opener: a contact-center contact, which the router records on the
 * conversation when its escalation starts a task (`startEscalationTask`), only on a type that declares `escalation`. Its events
 * are connector facts of the declared vendor alone (`<vendor>.<event type>` from `ae.connector`), and the key is read from the
 * fact's record reference at the path given here, never from the caller.
 */
export const PLATFORM_WATCH_KINDS: Readonly<Record<string, { vendor: string; keyPath: string; recordedOn: (typeKey: string) => boolean }>> = {
  [CONTACT_CENTER_WATCH_KIND]: { vendor: 'amazon-connect', keyPath: CONNECTOR_FACT_KEY_PATH, recordedOn: (typeKey) => !!CONVERSATION_TYPES[typeKey]?.escalation?.role },
};
/**
 * The watch kind of a process (DESIGN-PROCESSES sections 3 and 12): recorded by the runner of a conversation a process opened,
 * keyed `<process>.<process id>`, and attached only as a hand-off's target, so a hand-off answered back reaches it. No opener records it.
 */
export const PROCESS_WATCH_KIND = 'process';
/** The pattern a type declares to hold one conversation per process (DESIGN-PROCESSES section 12), keyed by the process id. */
export const PROCESS_CONVERSATION_PATTERN = 'process:{key}';

/** A connector as a connector watch kind is checked against: its id, its vendor and the classification it admits at. */
export interface DeclaredConnectorKind { id: string; vendor: string; classification?: string }

/**
 * A CONNECTOR'S OWN WATCH KIND (ADR-069 decision 4): the key an `open` step that `watches: 'fact'` records on the conversation it
 * opens, whose kind is the connector's id and whose id is the external record the receiver's record confirmed. The platform
 * records it from the confirmed fact alone, never from a caller, and only a fact of that connector, confirmed under that
 * connector's own record, reaches it. A kind the platform fixes, or one an opener records, is never a connector's, so no
 * connector's id can take another kind's keys.
 */
export function isConnectorWatchKind(kind: string, types: Readonly<Record<string, ConversationTypeConfig>> = CONVERSATION_TYPES): boolean {
  return REF_KIND.test(kind) && ![NAMED_WATCH_KIND, PATTERN_WATCH_KIND, PROCESS_WATCH_KIND].includes(kind) && !PLATFORM_WATCH_KINDS[kind]
    && !watchedKindSources(types).has(kind);
}

/** The declared connector a connector watch kind is, from a deployment's list of event connectors; undefined for any other kind. */
export function connectorWatchKindOf(kind: string, declared: readonly DeclaredConnectorKind[], types: Readonly<Record<string, ConversationTypeConfig>> = CONVERSATION_TYPES): DeclaredConnectorKind | undefined {
  return isConnectorWatchKind(kind, types) ? declared.find((c) => c.id === kind) : undefined;
}

/** The deployment's event connectors as the stacks hand them to a function (`CONNECTOR_KINDS`); an empty list where none is declared. */
export function declaredConnectorKinds(raw: string | undefined): DeclaredConnectorKind[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((c): c is DeclaredConnectorKind => !!c && typeof c.id === 'string' && typeof c.vendor === 'string'
      && (c.classification === undefined || typeof c.classification === 'string')) : [];
  } catch {
    return [];
  }
}
export type ConversationPatternVariable = (typeof CONVERSATION_PATTERN_VARIABLES)[number];
/** A pattern's literal characters, and the longest pattern. */
const PATTERN_LITERAL = /^[A-Za-z0-9:._-]*$/;
const MAX_PATTERN = 64;
/** A value a variable resolves to: the id alphabet, bounded. */
const MAX_PATTERN_VALUE = 128;
const PATTERN_VALUE = /^[A-Za-z0-9:._-]{1,128}$/;
/** The longest value a pattern may resolve to, which the creator's id check holds too. */
export const MAX_PATTERN_RESOLVED = 200;

/** The longest value a pattern can resolve to: its literal characters, and each variable at its longest. */
export function patternResolvedMax(pattern: string): number | undefined {
  const vars = patternVariables(pattern);
  if (!vars) return undefined;
  return pattern.replace(/\{[a-z]+\}/g, '').length + vars.length * MAX_PATTERN_VALUE;
}

/** The variables a pattern names, in order, or null where it names something else or is malformed. */
/**
 * WHETHER A CONVERSATION OF THIS TYPE IS ONE PERSON'S OWN: its pattern names `{person}`, the one person a confirmed connector fact
 * admitted alone (DESIGN-EVENT-TARGETS 11.2), so each person has one, and what they typed into a form may be said to them in it (WT137).
 */
export function isPersonsOwnType(type: string): boolean {
  const pattern = getConversationTypeConfig(type)?.conversationPattern;
  return typeof pattern === 'string' && (patternVariables(pattern) ?? []).includes('person');
}

/**
 * THE TYPE A PERSON'S OWN CONVERSATION IS AT A CLASSIFICATION, or undefined: the first type of that classification whose pattern names
 * `{person}` alone, so the person is all it needs to resolve (DESIGN-EVENT-TARGETS 14.5).
 */
export function ownConversationTypeOf(classification: string): string | undefined {
  const owns = Object.keys(CONVERSATION_TYPES).sort().filter((k) => {
    const c = CONVERSATION_TYPES[k];
    const vars = typeof c?.conversationPattern === 'string' ? patternVariables(c.conversationPattern) : null;
    return !!vars && vars.length > 0 && vars.every((v) => v === 'person') && (c.classifications as readonly string[] | undefined)?.includes(classification) === true;
  });
  // A DEPLOYMENT'S OWN TYPE AHEAD OF A CORE ONE, so a deployment says where its people's conversation is without changing the core.
  return owns.find((k) => !CORE_CONVERSATION_TYPE_KEYS.includes(k)) ?? owns[0];
}

/**
 * WHERE A PERSON'S OWN CONVERSATION IS when they name no classification: among the classifications their clearance reaches
 * (`reach`, their token's grants), the one whose own conversation the deployment declares, by the same preference as
 * `ownConversationTypeOf`, a deployment's own type ahead of a core one. A visitor cleared for an outside classification that
 * grants a shared one meets the deployment's people there, so their own conversation is the shared classification's. Undefined
 * where two classifications at the same preference both declare one: a person's own conversation is never guessed.
 */
export function ownClassificationWithin(reach: readonly string[], token: string): string | undefined {
  const declared = reach.filter((c) => ownConversationTypeOf(c) !== undefined);
  const deployments = declared.filter((c) => !CORE_CONVERSATION_TYPE_KEYS.includes(ownConversationTypeOf(c)!));
  const pick = (among: string[]) => (among.includes(token) ? token : among.length === 1 ? among[0] : undefined);
  return deployments.length ? pick(deployments) : pick(declared);
}

/**
 * WHETHER A RESOLVED PATTERN IS THE ONE THE TYPE'S PATTERN NAMES FOR THIS PERSON: true for a type whose pattern does not name
 * `{person}`, so only a person's own conversation is held to its person.
 */
export function patternResolvesForPerson(type: string, resolved: string, personId: string | undefined): boolean {
  const pattern = getConversationTypeConfig(type)?.conversationPattern;
  if (typeof pattern !== 'string' || !(patternVariables(pattern) ?? []).includes('person')) return true;
  if (!personId) return false;
  const vars = patternVariables(pattern) ?? [];
  if (vars.every((v) => v === 'person')) return resolveConversationPattern(pattern, { person: personId }) === resolved;
  // A pattern that names the person beside another variable: the person's id must be one of its parts.
  return resolved.split(/[:._-]/).includes(personId) || resolved.includes(personId);
}

export function patternVariables(pattern: string): ConversationPatternVariable[] | null {
  const out: ConversationPatternVariable[] = [];
  const literal = pattern.replace(/\{([a-z]+)\}/g, (_m, name: string) => {
    if (!(CONVERSATION_PATTERN_VARIABLES as readonly string[]).includes(name)) out.push('__unknown__' as ConversationPatternVariable);
    else out.push(name as ConversationPatternVariable);
    return '';
  });
  if (out.includes('__unknown__' as ConversationPatternVariable) || !PATTERN_LITERAL.test(literal)) return null;
  return out;
}

/**
 * WHAT A CONVERSATION PATTERN IS REFUSED FOR, checked at synth: a pattern on a type the platform does not open, one that names a
 * variable other than the declared ones, a literal outside the id alphabet, or more than its bound. Each error names the type.
 */
export function conversationPatternErrors(types: Readonly<Record<string, Pick<ConversationTypeConfig, 'conversationPattern' | 'initiation' | 'meeting'> & { openedBy?: ReadonlyArray<{ watches?: { kind: string } }> }>>): string[] {
  const errs: string[] = [];
  for (const [key, type] of Object.entries(types)) {
    // THE KIND A PATTERN TRIGGER IS MARKED WITH is reserved: no opener records a key of that kind.
    if ((type.openedBy ?? []).some((o) => o.watches?.kind === PATTERN_WATCH_KIND || o.watches?.kind === NAMED_WATCH_KIND || o.watches?.kind === PROCESS_WATCH_KIND)) errs.push(`${key}.openedBy records a "${PATTERN_WATCH_KIND}", "${NAMED_WATCH_KIND}" or "${PROCESS_WATCH_KIND}" key, kinds reserved for pattern, named and process triggers`);
    const p = type.conversationPattern;
    if (p === undefined) continue;
    if (typeof p !== 'string' || !p || p.length > MAX_PATTERN) { errs.push(`${key}.conversationPattern is 1 to ${MAX_PATTERN} characters`); continue; }
    if (type.initiation !== 'system' || type.meeting) errs.push(`${key}.conversationPattern is on a type the platform opens (initiation: 'system'), never a meeting's`);
    // ONE ANSWER TO WHICH CONVERSATION HOLDS A KEY: a type whose pattern names its conversations records no watch.
    if ((type.openedBy ?? []).some((o) => !!o.watches)) errs.push(`${key} declares both conversationPattern and an opener that watches a key; a pattern names its conversations, so it records no watch`);
    if (!patternVariables(p)) errs.push(`${key}.conversationPattern names only {${CONVERSATION_PATTERN_VARIABLES.join('}, {')}} and literal letters, digits, ':', '.', '_' and '-'`);
    // EVERY VALUE IT CAN RESOLVE TO FITS THE CONVERSATION'S ID, so an event is never refused for its length after it is attached.
    else if ((patternResolvedMax(p) ?? 0) > MAX_PATTERN_RESOLVED) errs.push(`${key}.conversationPattern can resolve to more than ${MAX_PATTERN_RESOLVED} characters, each variable being up to ${MAX_PATTERN_VALUE}`);
  }
  return errs;
}

/**
 * THE VALUE A PATTERN RESOLVES TO FOR ONE EVENT: each variable from the event's values, each in the id alphabet. Undefined where
 * a variable is missing or outside the alphabet, so nothing is created for an event the pattern cannot name.
 */
export function resolveConversationPattern(pattern: string, values: Readonly<Partial<Record<ConversationPatternVariable, string>>>): string | undefined {
  if (!patternVariables(pattern)) return undefined;
  let missing = false;
  const out = pattern.replace(/\{([a-z]+)\}/g, (_m, name: string) => {
    const v = values[name as ConversationPatternVariable];
    if (typeof v !== 'string' || !PATTERN_VALUE.test(v)) { missing = true; return ''; }
    return v;
  });
  return missing ? undefined : out;
}

/** Why no AWS event reaches a conversation of a type: undeclared, a meeting's conversation, or a type no key is watched in. */
export type EventUnreachableReason = 'undeclared' | 'meeting' | 'noWatchedKey';

/**
 * THE CONVERSATION TYPES AN AWS EVENT CAN REACH (DESIGN-EVENT-TARGETS sections 4 and 6), the one rule the workflow
 * validator, the console and the trigger API read. An event reaches a team room type's one room, or the conversation of
 * another type that watches the event's key, which an opener of that type records (`openedBy[].watches`). A meeting's
 * conversation is opened from its parent, one per meeting, and is neither. Undefined when an event can reach the type.
 */
export function eventUnreachableReason(typeKey: string | undefined): EventUnreachableReason | undefined {
  const config = typeKey ? CONVERSATION_TYPES[typeKey] : undefined;
  if (!config) return 'undeclared';
  if (config.meeting) return 'meeting';
  if (isTeamRoomType(typeKey) || isPatternType(typeKey)) return undefined;
  return (config.openedBy ?? []).some((o) => !!o.watches) || !!config.openedByWorkflow?.watches ? undefined : 'noWatchedKey';
}

/** Whether an AWS event can reach a conversation of this type (`eventUnreachableReason`). */
export function eventReachesType(typeKey: string | undefined): boolean {
  return eventUnreachableReason(typeKey) === undefined;
}

/** The type guest start opens a visitor's conversation as. */
export const GUEST_VISITOR_TYPE: ConversationTypeKey = 'guest-visitor';

/** The upgrade paths a type declares (T2). An unknown type declares none. */
export function upgradePathsOf(typeKey: string): ReadonlyArray<'bind' | 'claim'> {
  return CONVERSATION_TYPES[typeKey]?.upgrade?.paths ?? [];
}

/**
 * WHERE A PATH B CLAIM FROM A CONVERSATION OF THIS TYPE ADMITS ITS ACCOUNT: the person's own type at the one classification
 * the upgrade's `into` permits (`ownConversationTypeOf`, a deployment's own ahead of the core), and that classification. Null
 * when the type declares no claim or names no `into`, and when `into` permits other than one classification. A deployment that
 * declares its own person's type there lands the claim's person in it, without changing the core type.
 */
export function claimTargetOf(typeKey: string, grantsOf?: (classification: string) => readonly string[]): { typeKey: ConversationTypeKey; classification: Classification } | null {
  const upgrade = CONVERSATION_TYPES[typeKey]?.upgrade;
  if (!upgrade?.paths.includes('claim') || !upgrade.into) return null;
  const into = CONVERSATION_TYPES[upgrade.into];
  if (!into?.classifications || into.classifications.length !== 1) return null;
  // Where the account's clearance reaches a classification the deployment declares the person's own conversation at, the visit
  // lands there (`ownClassificationWithin`), as the person's own conversation opens there.
  const classification = (grantsOf ? ownClassificationWithin(grantsOf(into.classifications[0]), into.classifications[0]) : undefined) ?? into.classifications[0];
  return { typeKey: ownConversationTypeOf(classification) ?? upgrade.into, classification };
}

/**
 * WHERE A PATH A BIND FROM A CONVERSATION OF THIS TYPE LANDS (P-11): the person's own type at the account's own classification
 * (`ownConversationTypeOf`), undefined where that classification declares none, or null when no bind continues there.
 *
 * The bound AppInstanceUser is vended at its sign-in's classification, which never includes the visitor's, so the visitor's
 * conversation is out of its reach, and the visit continues where the visitor assistant's `visit-became-person` workflow hands
 * it off. Null when the type declares no `bind`, and for a classification the visitor's own type permits: a bind never
 * continues at the visitor's classification.
 */
export function bindTargetOf(typeKey: string, classification: string, grantsOf?: (classification: string) => readonly string[]): { typeKey: ConversationTypeKey | undefined; classification: Classification } | null {
  if (!upgradePathsOf(typeKey).includes('bind')) return null;
  if (classificationAllowedForType(typeKey, classification)) return null;
  const landing = (grantsOf ? ownClassificationWithin(grantsOf(classification), classification) : undefined) ?? classification;
  return { typeKey: ownConversationTypeOf(landing), classification: landing as Classification };
}

/** A type's invitations with every default applied. */
export interface ResolvedInvitationPolicy {
  modes: ReadonlyArray<RedemptionMode>;
  default: RedemptionMode;
  linkClassifications: Classification[];
  expiresInDays: number;
}

/**
 * THE INVITATIONS A TYPE DECLARES, with its defaults, or null when nobody may be invited into it: an
 * unknown type (a typo must never open a conversation to invitations), a type that declares none, and a
 * type whose people come from a membership source, whose reconcile would remove the invitee.
 */
export function invitationPolicyOf(typeKey: string): ResolvedInvitationPolicy | null {
  const config = CONVERSATION_TYPES[typeKey];
  const p = config?.invitations;
  if (!p || !p.modes?.length || membershipSourceFor(typeKey)) return null;
  return {
    modes: [...p.modes],
    default: p.modes.includes(p.default) ? p.default : p.modes[0],
    linkClassifications: p.modes.includes('link') ? [...(p.linkClassifications ?? [])] : [],
    expiresInDays: Math.min(Math.max(1, p.expiresInDays ?? DEFAULT_INVITATION_DAYS), MAX_INVITATION_DAYS),
  };
}

/**
 * The type of a conversation that carries no registered type: an ordinary one.
 *
 * A CONVERSATION STAMPED BEFORE TYPES STOPPED BEING NAMED AFTER CLASSIFICATIONS resolves here too. Its
 * stamp reads `basic`, `standard` or `premium`, none of which is a registered type any more, and every
 * one of those conversations was an ordinary conversation - so this fallback is the right answer for
 * them, with no migration and no alias table. The CLASSIFICATION is never consulted to choose a type.
 */
export const DEFAULT_CONVERSATION_TYPE: ConversationTypeKey = 'general';

/**
 * Resolve the conversation-type key for a turn: the type stamped on the conversation when it is a
 * registered one, otherwise {@link DEFAULT_CONVERSATION_TYPE}. An unregistered stamp (a typo, or a key
 * from before the rename) degrades to the ordinary type rather than disabling policy.
 */
export function resolveConversationTypeKey(opts: { explicitType?: string }): ConversationTypeKey {
  const { explicitType } = opts;
  if (explicitType && CONVERSATION_TYPES[explicitType]) return explicitType;
  return DEFAULT_CONVERSATION_TYPE;
}

/** Look up a type's config, falling back to the default type's config for an
 *  unknown key (never returns undefined). */
export function getConversationTypeConfig(typeKey: string): ConversationTypeConfig {
  return CONVERSATION_TYPES[typeKey] ?? CONVERSATION_TYPES[DEFAULT_CONVERSATION_TYPE];
}

/**
 * MAY a conversation of this type carry this classification? (ADR-053 decision 1.)
 *
 * The type's declaration is a CHECK, not a value the creator reads. Classification arrives at creation
 * as its own parameter - from a person's own group membership, or from the conversation an event
 * concerned - and the type says which values it permits. Reading the classification OFF the type
 * instead would make a creator able to mint a conversation at any classification a config file names,
 * which is the one thing that must not be possible while the tag is the only axis IAM evaluates
 * (tenet P4).
 *
 * A TYPE WITH NO `classifications` LIST PERMITS ANY, and that is what an ordinary conversation is: the
 * opener's own clearance decides its classification. Refusing an ADMIN-PLANE classification is the
 * creator's job (`profiles.isConversational`), not the type's, because it is true of every type.
 *
 * AN UNKNOWN TYPE PERMITS NOTHING. {@link getConversationTypeConfig} falls back to the default type for
 * an unknown key, which is right for reading a policy dimension and wrong for an authorization check:
 * it would let a typo'd type key be created at the default type's classification.
 */
export function classificationAllowedForType(typeKey: string, classification: string): boolean {
  const config = CONVERSATION_TYPES[typeKey];
  if (!config) return false;
  if (!config.classifications) return true;
  return config.classifications.includes(classification as Classification);
}

/**
 * THE ISSUERS A TYPE NARROWS ADMISSION TO (T1, FR23), or null when it narrows nothing. An unknown type admits
 * no issuer: a typo must never open a conversation wider than the type it meant.
 */
export function admittedIssuersOf(typeKey: string): readonly string[] | null {
  const config = CONVERSATION_TYPES[typeKey];
  if (!config) return [];
  const list = (config.admitsIssuers ?? []).map((x) => x.trim()).filter(Boolean);
  return config.admitsIssuers === undefined ? null : list;
}

/**
 * MAY A PERSON SIGNED IN THROUGH THESE ISSUERS BE ADMITTED TO A CONVERSATION OF THIS TYPE? (T1, FR23.)
 *
 * Applied after the clearance check and never in place of it: true does not admit anybody the
 * classification refuses. A type that declares no issuer list admits every issuer; one that declares a list
 * admits a person when any issuer they sign in through is on it, and a person with no issuer at all (an
 * invitee before redemption, a service principal) only when it declares none.
 */
export function typeAdmitsIssuers(typeKey: string, issuerIds: readonly string[]): boolean {
  const admitted = admittedIssuersOf(typeKey);
  if (admitted === null) return Boolean(CONVERSATION_TYPES[typeKey]);
  return issuerIds.some((id) => admitted.includes(id));
}

/**
 * The membership source a type ENFORCES, or `undefined` for a manual type. An unknown key is manual: a
 * typo must never make a conversation remove its members.
 */
export function membershipSourceFor(typeKey: string): MembershipSource | undefined {
  const src = CONVERSATION_TYPES[typeKey]?.membershipSource;
  if (!src) return undefined;
  const group = src.group?.trim() || undefined;
  const list = (src.list ?? []).map((x) => x.trim()).filter(Boolean);
  if (!group && !list.length) return undefined;
  return { ...(group ? { group } : {}), ...(list.length ? { list } : {}) };
}

/** Every group some type sources its membership from - what a group-change event is matched against. */
export function membershipSourceGroups(classification?: string): string[] {
  const groups = new Set<string>();
  for (const [key] of Object.entries(CONVERSATION_TYPES)) {
    if (classification && !classificationAllowedForType(key, classification)) continue;
    const g = membershipSourceFor(key)?.group;
    if (g) groups.add(g);
  }
  return [...groups].sort();
}

/** The registered types whose membership is sourced from `group` and which permit `classification`. */
export function typesSourcedFromGroup(group: string, classification: string): string[] {
  return Object.keys(CONVERSATION_TYPES).filter((key) =>
    membershipSourceFor(key)?.group === group && classificationAllowedForType(key, classification));
}

/** Every registered type that enforces a membership source and permits `classification`. */
export function sourcedTypes(classification: string): string[] {
  return Object.keys(CONVERSATION_TYPES).filter((key) =>
    !!membershipSourceFor(key) && classificationAllowedForType(key, classification));
}

/** Is the user-facing live drift flow enabled for this conversation type? */
export function isDriftEnabledForType(typeKey: string): boolean {
  return getConversationTypeConfig(typeKey).driftEnabled;
}




/**
 * The membership source as the short string stamped on a conversation at creation - `group:ops`, `list`,
 * or `group:ops+list` - for the paths that read the stamp rather than the registry. `undefined` is manual.
 */
export function membershipSourceStamp(typeKey: string): string | undefined {
  const src = membershipSourceFor(typeKey);
  if (!src) return undefined;
  return [src.group ? `group:${src.group}` : '', src.list?.length ? 'list' : ''].filter(Boolean).join('+');
}
