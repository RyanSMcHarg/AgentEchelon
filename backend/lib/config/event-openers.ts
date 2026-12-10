/**
 * WHICH EVENTS OPEN WHICH CONVERSATION TYPE: the declaration a type's `openedBy` carries (ADR-053 Phase 1).
 *
 * A conversation type that an event opens says so on itself, in the registry (`openedBy` on
 * {@link ConversationTypeConfig}). Each entry is one EventBridge rule on the classification stack the type
 * permits, and the rule's one target is that classification's typed-conversation creator
 * (`lambda/src/typed-conversation-from-event.ts`). Nothing else decides it: a type with no `openedBy` has no
 * rule, and an event nobody declared reaches no creator.
 *
 * ── WHAT AN OPENER DECLARES, AND WHAT IT CANNOT ──────────────────────────────────────────────────
 *
 *   - THE EVENT, as an EventBridge pattern: `source`, `detailType`, an optional `detail` filter, and the bus
 *     it arrives on (`eventBus`, absent for the account's default bus). A vendor's partner event bus is named
 *     by its event source name, exactly as a connector names one (`connectors.ts`); a CloudWatch alarm
 *     state change is `source: 'aws.cloudwatch'`, `detailType: 'CloudWatch Alarm State Change'` on the
 *     default bus. Neither needs a code change: each is one entry here.
 *   - WHERE THE CREATOR'S INPUT COMES FROM: per field, a path into the event (`fields`) or a fixed value
 *     (`values`). The fields are the person the conversation is for, its label, its one-line summary, and
 *     the conversation it concerns. Nothing else is read from the event.
 *
 * It CANNOT declare a classification for the event to carry, and the event cannot supply one. The
 * classification is the stack's: the rule is built on the stack of the one classification the opener
 * resolves to (`classification`, required only when the type permits several), the creator creates at the
 * classification it was deployed with, and the type it opens is the opener's, named by the rule and never
 * by the event (`openerById`). `assertEventOpeners` refuses a field naming either at synth.
 *
 * ── THE PLATFORM'S OWN OPS EVENT ─────────────────────────────────────────────────────────────────
 *
 * `ae.ops` / `Incident opened` is the event `scripts/send-ops-event.mjs` puts on the default bus, and the
 * shipped `ops` type is opened by it. Like `ae.alert`, it carries `detail.instance`, and the rule matches
 * this deployment's instance only (`matchInstance`), so two deployments in one account do not both open a
 * room for one event.
 */
import type { Classification } from './model-strategy';
import { eventValuePath, eventValuesOf, typedEventValue, valueAt, type EventValues } from '../../lambda/src/lib/event-values';

/** The connector receiver's source (`CONNECTOR_FACT_SOURCE`), which no declared opener may name. */
const CONNECTOR_FACT_SOURCE_OPENS_NOTHING = 'ae.connector';

/** A CloudWatch alarm's change: its source and its detail type, as EventBridge names them. */
export const CLOUDWATCH_SOURCE = 'aws.cloudwatch';
export const ALARM_STATE_CHANGE = 'CloudWatch Alarm State Change';

/** The source the platform's own operations events carry (`scripts/lib/ops-event.cjs` writes the same). */
export const OPS_EVENT_SOURCE = 'ae.ops';
/** The detail type of an operations event that opens an `ops` conversation. */
export const OPS_INCIDENT_OPENED = 'Incident opened';

/** How the process event bus's name ends: `<instance prefix>-process`. Every own bus is named beside it. */
export const PROCESS_BUS_SUFFIX = '-process';

/**
 * THE ADMIN NOTICE BUS'S KEY (DESIGN-EVENT-TARGETS 13.2): the platform's notices travel on `<instance prefix>-admin-notices`, the
 * name an own bus keyed `admin-notices` would take, so no opener may declare that key and stand up a second bus of the same name.
 */
export const ADMIN_NOTICES_BUS_KEY = 'admin-notices';

/**
 * THE DEPLOYMENT'S OWN EVENT BUSES, named in an opener as `ae:<key>` (a bus name never holds a colon, so the two cannot be
 * confused). A bus is declared by the openers that name it: a conversation type the deployment declares (`conversationTypes`
 * in deploy.config.json) opens from `ae:<key>`, and that bus carries exactly the sources its openers name ({@link ownBusesOf}).
 * Each is created by the Messaging stack under the instance's prefix (`ownEventBusName`), and its resource policy admits only
 * its sources, put only by the principals the deployment declares (`eventBusPublishers`). A source an own bus carries is
 * carried by that bus alone: an opener of it on any other bus is refused at synth, so an event of that source put on the
 * default bus opens nothing, and a watch trigger of it is written on its bus, by the trigger service alone.
 */
export const OWN_BUS_PREFIX = 'ae:';
/** One own bus: the sources it carries. */
export interface OwnEventBus { sources: readonly string[] }
/** The own bus an opener's `eventBus` names, by its key; undefined for the default bus or a bus named outright. */
export function ownBusKey(eventBus: string | undefined): string | undefined {
  return eventBus?.startsWith(OWN_BUS_PREFIX) ? eventBus.slice(OWN_BUS_PREFIX.length) : undefined;
}
/** A well-formed own bus key: a lowercase name, never the process bus's (`process`) or the admin notice bus's (`admin-notices`). */
export const isOwnBusKey = (key: string): boolean =>
  /^[a-z][a-z0-9-]{0,30}$/.test(key) && `-${key}` !== PROCESS_BUS_SUFFIX && key !== ADMIN_NOTICES_BUS_KEY;
/** The own buses the openers of `types` name, each with the sources its openers name there, in key order. */
export function ownBusesOf(types: Readonly<Record<string, OpenedTypeView>>): Record<string, OwnEventBus> {
  const out = new Map<string, Set<string>>();
  for (const type of Object.values(types)) {
    for (const opener of type.openedBy ?? []) {
      const key = ownBusKey(opener.eventBus);
      if (key === undefined || !isOwnBusKey(key) || !opener.source?.trim()) continue;
      if (!out.has(key)) out.set(key, new Set());
      out.get(key)!.add(opener.source);
    }
  }
  return Object.fromEntries([...out.keys()].sort().map((k) => [k, Object.freeze({ sources: Object.freeze([...out.get(k)!].sort()) })]));
}
/**
 * THE OWN BUSES OF THE TYPES THIS PROCESS RUNS, installed beside the deployment's declared types
 * (`installDeploymentConversationTypes`). Empty where no declared type opens from one.
 */
let installedOwnBuses: Readonly<Record<string, OwnEventBus>> = Object.freeze({});
/** Install the own buses of the types this process runs. Called by the conversation-type registry alone. */
export function installOwnEventBuses(buses: Readonly<Record<string, OwnEventBus>>): void {
  installedOwnBuses = Object.freeze({ ...buses });
}
/** The own buses of the types this process runs, by key. Read at call time, never captured at module load. */
export function ownEventBuses(): Readonly<Record<string, OwnEventBus>> {
  return installedOwnBuses;
}
/** The own bus that carries a source, by its key; undefined for a source no own bus carries. */
export function ownBusOfSource(source: string, buses: Readonly<Record<string, OwnEventBus>> = installedOwnBuses): string | undefined {
  return Object.entries(buses).find(([, b]) => b.sources.includes(source))?.[0];
}
/**
 * THE NAMES OF THE OWN BUSES, read beside the process event bus's name (`<instance prefix>-process`), which every router and
 * the trigger service are already told: each own bus is `<instance prefix>-<key>`, the name the Messaging stack gives it
 * (`ownEventBusName`). No process bus named, or one not named that way, and no own bus is known.
 */
export function ownBusNamesBeside(processBusName: string | undefined): Readonly<Record<string, string>> {
  if (!processBusName || !processBusName.endsWith(PROCESS_BUS_SUFFIX) || processBusName.length === PROCESS_BUS_SUFFIX.length) return {};
  const prefix = processBusName.slice(0, -PROCESS_BUS_SUFFIX.length);
  return Object.fromEntries(Object.keys(installedOwnBuses).map((k) => [k, `${prefix}-${k}`]));
}

/**
 * The creator inputs an opener may fill. The conversation type and the classification are not among them.
 * `watchesAlarm` names the CloudWatch alarm the conversation watches (ADR-061, the incident watch): the conversation it
 * opens runs `alarm-state-changed` when that alarm changes state, and the classification's stack builds the rule that
 * delivers those changes to its router. `service` names the system the event is about (an alarm's metric namespace, a
 * vendor's product) and is read for the room's name alone (`name` on the type, `lambda/src/lib/conversation-name.ts`).
 */
export const OPENER_FIELDS = ['forPerson', 'topicLabel', 'summary', 'concernedChannelArn', 'watchesAlarm', 'service'] as const;
export type OpenerField = (typeof OPENER_FIELDS)[number];

/**
 * One event that opens a conversation of the type it is declared on.
 */
export interface EventOpener {
  /**
   * The bus the rule listens on, by name. Absent: the account's default bus, which is where a custom
   * application event put without a bus name, a CloudWatch alarm state change and every other AWS service
   * event arrive. A vendor's partner event bus is named by its partner event source name. One of the
   * deployment's own buses is named `ae:<key>` ({@link ownBusesOf}).
   */
  eventBus?: string;
  /** The event's `source`, matched exactly. */
  source: string;
  /** The event's `detail-type`, matched exactly. */
  detailType: string;
  /** An EventBridge content filter on `detail`, as an event pattern fragment. It narrows and grants nothing. */
  detail?: Record<string, unknown>;
  /**
   * Match only events whose `detail.instance` names this deployment, as every platform event (`ae.alert`,
   * `ae.ops`) carries. Set for a platform source; a vendor or AWS service event carries no instance.
   */
  matchInstance?: boolean;
  /**
   * The classification the rule is built at. Required when the type permits more than one classification
   * (or declares none), so one event never opens a room at each; absent otherwise, and then the type's one
   * classification. It must be one the type permits.
   */
  classification?: Classification;
  /** Per field, a JSON path into the event (`$.detail.onCall`), read by the creator when the event arrives. */
  fields?: Partial<Record<OpenerField, string>>;
  /** Per field, a fixed value, for what the event does not carry (the person an alarm opens a room for). */
  values?: Partial<Record<OpenerField, string>>;
  /**
   * THE KEY THE CONVERSATION WATCHES (DESIGN-EVENT-TARGETS section 3): the kind is declared here and belongs to this
   * opener's source alone; the id is read from the event at `path`. A later event carrying the same key reaches the
   * conversation through a watch trigger.
   */
  watches?: { kind: string; path: string };
  /**
   * THE PEOPLE THE EVENT NAMES BESIDE THE ONE IT IS FOR, by field name: a JSON path per named person field
   * (`{ technician: '$.detail.technician', customer: '$.detail.customer' }`). A participant role takes its holder from
   * one with `{ event: 'person', field }` (DESIGN-CONVERSATION-TYPES section 6.1). The creator resolves each as it
   * resolves `forPerson` and admits each against the conversation's classification; a field this map does not declare
   * is never read, so it names nobody.
   */
  people?: Record<string, string>;
  /**
   * THE VALUES THE OPENED CONVERSATION'S RUN RECEIVES (DESIGN-EVENT-TARGETS section 14.2, WT136): each a name, a type and an
   * optional path under `$.detail.`, read by the creator and re-checked by the router against what the `conversation-opened`
   * workflow declares it `receives`. An `email`, `url` or `text` value is fenced: said only to the person the conversation is for.
   */
  eventValues?: EventValues;
  /**
   * THE ROLE THE CONVERSATION IS FOR, in place of a person (DESIGN-EVENT-TARGETS section 14.6): a participant role the type
   * declares with one holder, fixed here and never read from the event, so an event that names no AE person (a form's
   * requester) opens a conversation for the people who act on it. The creator resolves the role's sole holder at the time.
   */
  forRole?: string;
}

/** A named person field of an opening event: lowercase letters, digits and hyphens. */
export const OPENER_PERSON_FIELD = /^[a-z][a-z0-9-]{0,31}$/;
/** The most named person fields one opener declares. */
export const MAX_OPENER_PEOPLE = 8;

/** A watched key's kind: declared by the platform, never read from an event. */
export const REF_KIND = /^[a-z0-9-]{1,40}$/;
/**
 * A watched key's id, as read from an event: an incident id, or an ARN read at `$.resources[...]`, so `/` is part of an id and
 * the length holds a full ARN. `#` separates the parts of the key's watch item, so it never appears in an id.
 */
export const REF_ID = /^[A-Za-z0-9._:/-]{1,1024}$/;
/** The most keys one conversation watches. */
export const MAX_WATCHED_REFS = 8;

/**
 * A WATCHED KEY'S ID, NORMALIZED ONE WAY for every reader: the creator reading the opening event and the router reading a
 * later one. A string is trimmed and a number written in decimal; anything else, or a value outside {@link REF_ID}, is none.
 */
export function refId(value: unknown): string | undefined {
  const s = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
  return s && REF_ID.test(s) ? s : undefined;
}

/** A key as the conversation's row lists it: `<kind>#<id>`. */
export const refKey = (kind: string, id: string): string => `${kind}#${id}`;

/** A path a watched key may be read from: a plain path into the event's `detail` or `resources`, nothing in the envelope. */
export function isRefPath(path: string): boolean {
  return PATH.test(path) && (path.startsWith('$.detail.') || path.startsWith('$.resources['));
}

/** The source an event is matched on, with its bus, so one kind belongs to one place. */
export const openerSourceOf = (opener: Pick<EventOpener, 'eventBus' | 'source'>): string => `${opener.eventBus ?? 'default'}|${opener.source}`;

/** Where the platform's own ops event carries each field (`scripts/lib/ops-event.cjs` writes this shape). */
export const PLATFORM_EVENT_FIELDS: Readonly<Record<OpenerField, string>> = {
  forPerson: '$.detail.forPerson',
  topicLabel: '$.detail.topicLabel',
  summary: '$.detail.summary',
  concernedChannelArn: '$.detail.concernedChannelArn',
  watchesAlarm: '$.detail.alarmName',
  service: '$.detail.service',
};

/** Whether an opener can name an alarm its conversation watches, which builds the incident-watch rule at its classification. */
export const openerWatchesAlarms = (opener: EventOpener): boolean => Boolean(opener.fields?.watchesAlarm || opener.values?.watchesAlarm);

/** The shape of a path the creator reads: `$` followed by `.name` or `[index]` steps, nothing else. */
const PATH = /^\$(\.[A-Za-z0-9_-]+|\[\d+\])+$/;

/** The minimal view of a conversation type an opener is checked against. */
export interface OpenedTypeView {
  classifications?: readonly string[];
  initiation?: string;
  /** A meeting's own conversation, which only a meeting's start opens. */
  meeting?: unknown;
  /** An event opens it about something outside the deployment's conversations, so it concerns none (`standalone`). */
  standalone?: boolean;
  openedBy?: readonly EventOpener[];
  /** The participant roles the type declares, which an opener's `forRole` names. */
  participants?: { participantRoles?: Readonly<Record<string, { holders?: 'one' | 'many' }>> };
}

/** One declared opener, resolved: its stable id, the type it opens, and the classification it is built at. */
export interface ResolvedOpener {
  /** `<type key>#<index>`: what the rule names to the creator, and the rule's construct id. */
  id: string;
  typeKey: string;
  classification: string;
  opener: EventOpener;
}

/**
 * EVERY DECLARED OPENER, CHECKED, or a thrown list of what is wrong with them. Run at synth by the stack that
 * builds the rules, and by a unit test over the shipped registry.
 *
 * Refused: a type no event may open (a person opens it, `initiation` absent or `user`); an opener with no
 * source or detail type; a classification the type does not permit, or none where the type permits several;
 * a field outside {@link OPENER_FIELDS} (a classification or a conversation type above all); a path that is
 * not a plain path; a field declared both as a path and as a value; no person; and, for a type that concerns
 * another conversation, no concerned conversation.
 */
export function resolveEventOpeners(types: Readonly<Record<string, OpenedTypeView>>): ResolvedOpener[] {
  const errors: string[] = [];
  const out: ResolvedOpener[] = [];
  // THE OWN BUSES THESE OPENERS DECLARE, each carrying the sources named on it.
  const ownBuses = ownBusesOf(types);
  // ONE SOURCE PER WATCHED KIND, across every type, so one source's events cannot reach another's conversations.
  const kindSource = new Map<string, string>();
  for (const [typeKey, type] of Object.entries(types)) {
    (type.openedBy ?? []).forEach((opener, index) => {
      const at = `conversation type "${typeKey}" openedBy[${index}]`;
      const before = errors.length;
      if (!type.initiation || type.initiation === 'user') {
        errors.push(`${at}: a person opens this type (initiation "${type.initiation ?? 'user'}"), so no event may`);
      }
      // A MEETING'S CONVERSATION IS OPENED BY ITS MEETING'S START, never by an event, which the creator refuses at run time.
      if (type.meeting) errors.push(`${at}: a meeting's own conversation is opened by its meeting's start, so no event may`);
      if (!opener.source?.trim()) errors.push(`${at}: names no source`);
      // A CONNECTOR FACT OPENS NOTHING BY DECLARATION: it reaches a conversation through an attached trigger, which the router
      // confirms against the connector receiver's own record before anything is read from it (ADR-069 decision 2). An opener
      // reads its people and its key straight from the event, which any principal the default bus admits could have put.
      if (opener.source === CONNECTOR_FACT_SOURCE_OPENS_NOTHING) errors.push(`${at}: the source ${CONNECTOR_FACT_SOURCE_OPENS_NOTHING} is a connector fact, which reaches a conversation only through an attached trigger that confirms it against the receiver's record`);
      if (!opener.detailType?.trim()) errors.push(`${at}: names no detail type`);
      // AN OWN BUS'S SOURCE IS OPENED FROM THAT BUS ALONE, and an own bus carries only its declared sources.
      const ownKey = ownBusKey(opener.eventBus);
      const carriers = opener.source ? Object.entries(ownBuses).filter(([, b]) => b.sources.includes(opener.source)).map(([k]) => k) : [];
      if (ownKey !== undefined && !isOwnBusKey(ownKey)) {
        errors.push(`${at}: eventBus "${opener.eventBus}" is not an own bus's name (${OWN_BUS_PREFIX}<lowercase key>, never ${OWN_BUS_PREFIX}process or ${OWN_BUS_PREFIX}${ADMIN_NOTICES_BUS_KEY})`);
      } else if (carriers.length > 1) {
        errors.push(`${at}: the source ${opener.source} is named on the own buses ${carriers.map((k) => OWN_BUS_PREFIX + k).join(', ')}; a source is carried by one bus`);
      } else if (carriers.length === 1 && ownKey !== carriers[0]) {
        errors.push(`${at}: the source ${opener.source} is carried by the own bus ${OWN_BUS_PREFIX}${carriers[0]} alone, so its opener names that bus`);
      }
      const permitted = type.classifications ?? [];
      let classification = opener.classification as string | undefined;
      if (classification) {
        if (permitted.length && !permitted.includes(classification)) {
          errors.push(`${at}: classification "${classification}" is not one the type permits (${permitted.join(', ')})`);
        }
      } else if (permitted.length === 1) {
        classification = permitted[0];
      } else {
        errors.push(`${at}: the type permits ${permitted.length ? permitted.join(', ') : 'any classification'}, so the opener must name the one classification its rule is built at`);
      }
      for (const [kind, map] of [['fields', opener.fields], ['values', opener.values]] as const) {
        for (const [key, value] of Object.entries(map ?? {})) {
          if (!(OPENER_FIELDS as readonly string[]).includes(key)) {
            errors.push(`${at}: ${kind}.${key} is not a field an opener fills (${OPENER_FIELDS.join(', ')}); `
              + 'the classification and the conversation type are never read from an event');
            continue;
          }
          if (typeof value !== 'string' || !value.trim()) errors.push(`${at}: ${kind}.${key} is empty`);
          else if (kind === 'fields' && !PATH.test(value)) errors.push(`${at}: fields.${key} "${value}" is not a plain JSON path ($.detail.name)`);
        }
      }
      for (const key of OPENER_FIELDS) {
        if (opener.fields?.[key] && opener.values?.[key]) errors.push(`${at}: ${key} is declared both as a path and as a value`);
      }
      if (opener.people !== undefined) {
        const people = opener.people;
        if (!people || typeof people !== 'object' || Array.isArray(people)) errors.push(`${at}: people maps a person field's name to its path`);
        else {
          const names = Object.keys(people);
          if (names.length > MAX_OPENER_PEOPLE) errors.push(`${at}: people declares ${names.length} person fields; at most ${MAX_OPENER_PEOPLE}`);
          for (const [name, path] of Object.entries(people)) {
            if (!OPENER_PERSON_FIELD.test(name)) errors.push(`${at}: people.${name} is not a person field name (${OPENER_PERSON_FIELD.source})`);
            if (typeof path !== 'string' || !isPersonPath(path)) errors.push(`${at}: people.${name} "${String(path)}" is not a plain path under $.detail.`);
          }
        }
      }
      if (opener.eventValues !== undefined) {
        const declared = eventValuesOf(opener.eventValues);
        if ('error' in declared) errors.push(`${at}: eventValues: ${declared.error}`);
      }
      const has = (key: OpenerField) => Boolean(opener.fields?.[key] || opener.values?.[key]);
      if (opener.forRole !== undefined) {
        const role = type.participants?.participantRoles?.[String(opener.forRole)];
        if (!role) errors.push(`${at}: forRole "${String(opener.forRole)}" is not a participant role the type declares`);
        else if (role.holders !== 'one') errors.push(`${at}: forRole "${String(opener.forRole)}" has more than one holder, so it names nobody the conversation is for`);
        if (has('forPerson')) errors.push(`${at}: names both a person and a role the conversation is for; it is for one`);
      } else if (!has('forPerson')) errors.push(`${at}: names no person the conversation is for (fields.forPerson, values.forPerson or forRole)`);
      if (type.initiation !== 'system' && !type.standalone && !has('concernedChannelArn')) {
        errors.push(`${at}: the type concerns another conversation, so the opener must say where it comes from (concernedChannelArn)`);
      }
      if (opener.watches) {
        if (!REF_KIND.test(opener.watches.kind ?? '')) errors.push(`${at}: watches.kind "${opener.watches.kind}" is not a kind (${REF_KIND.source})`);
        if (!isRefPath(opener.watches.path ?? '')) errors.push(`${at}: watches.path "${opener.watches.path}" is not a plain path under $.detail. or $.resources[`);
        else if (opener.source?.trim()) {
          const source = openerSourceOf(opener);
          const held = kindSource.get(opener.watches.kind);
          if (held && held !== source) errors.push(`${at}: watches.kind "${opener.watches.kind}" already belongs to source ${held}; a kind belongs to one source`);
          else kindSource.set(opener.watches.kind, source);
        }
      }
      if (errors.length === before && classification) {
        out.push({ id: `${typeKey}#${index}`, typeKey, classification, opener });
      }
    });
  }
  if (errors.length) throw new Error(`Event openers are invalid:\n  - ${errors.join('\n  - ')}`);
  return out;
}

/**
 * EACH WATCHED KIND'S ONE SOURCE, as the declared openers bind it: what a watch trigger's attach checks its own source
 * against, so a trigger on another source cannot deliver events to conversations of that kind.
 */
export function watchedKindSources(types: Readonly<Record<string, OpenedTypeView>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const o of resolveEventOpeners(types)) if (o.opener.watches) out.set(o.opener.watches.kind, openerSourceOf(o.opener));
  return out;
}

/** The key an opener's event names for its conversation to watch: undefined when the opener declares none or the event carries none, null when its value is not an id. */
export function openerWatchKey(opener: EventOpener, event: unknown): { kind: string; id: string } | null | undefined {
  if (!opener.watches) return undefined;
  // AN EVENT THAT CARRIES NO KEY opens a conversation that watches nothing; one that carries a value that is not an id is refused.
  const raw = rawAtPath(event, opener.watches.path);
  if (raw === undefined || raw === null || raw === '') return undefined;
  const id = refId(raw);
  return id ? { kind: opener.watches.kind, id } : null;
}

/** The openers whose rules a classification's stack builds. */
export function eventOpenersAt(types: Readonly<Record<string, OpenedTypeView>>, classification: string): ResolvedOpener[] {
  return resolveEventOpeners(types).filter((o) => o.classification === classification);
}

/**
 * THE OWN BUSES A DEPLOYMENT STANDS UP: the keys an opener of a declared classification names (`ae:<key>`), and no other. Each is
 * created with its policies, and its trigger-service grants and relay permissions follow it, only where its rule is built; a
 * deployment whose types open nothing from an own bus has none.
 */
export function ownBusesInUse(types: Readonly<Record<string, OpenedTypeView>>, classifications: readonly string[]): string[] {
  const keys = new Set(resolveEventOpeners(types)
    .filter((o) => classifications.includes(o.classification))
    .map((o) => ownBusKey(o.opener.eventBus))
    .filter((k): k is string => k !== undefined));
  return Object.keys(ownBusesOf(types)).filter((k) => keys.has(k));
}

/** The declared opener a rule names, or undefined. The type it opens is the opener's, never the event's. */
export function openerById(types: Readonly<Record<string, OpenedTypeView>>, id: string): ResolvedOpener | undefined {
  return resolveEventOpeners(types).find((o) => o.id === id);
}

/** The value at a plain JSON path in an event, as a trimmed string, or undefined when absent or not a string. */
export function valueAtPath(event: unknown, path: string): string | undefined {
  const at = rawAtPath(event, path);
  if (typeof at === 'number' || typeof at === 'boolean') return String(at);
  return typeof at === 'string' && at.trim() ? at.trim() : undefined;
}

/** The value at a plain JSON path in an event, as it is, or undefined when the path is not plain or leads nowhere. */
export function rawAtPath(event: unknown, path: string): unknown {
  if (!PATH.test(path)) return undefined;
  let at: unknown = event;
  for (const step of path.slice(1).match(/\.[A-Za-z0-9_-]+|\[\d+\]/g) ?? []) {
    if (at === null || typeof at !== 'object') return undefined;
    const key = step.startsWith('[') ? Number(step.slice(1, -1)) : step.slice(1);
    at = (at as Record<string | number, unknown>)[key];
  }
  return at;
}

/** A path a named person field may be read from: a plain path into the event's `detail`. */
export function isPersonPath(path: string): boolean {
  return PATH.test(path) && path.startsWith('$.detail.');
}

/**
 * THE NAMED PEOPLE AN OPENER READS FROM ONE EVENT: each person field it declares in `people`, at its path, as the entry
 * the creator resolves (an AppInstanceUser ARN, an address, a subject). Only declared fields are read, so a field the
 * event carries and the opener does not declare names nobody.
 */
export function openerPeople(opener: Pick<EventOpener, 'people'>, event: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, path] of Object.entries(opener.people ?? {})) {
    if (!OPENER_PERSON_FIELD.test(name) || typeof path !== 'string' || !isPersonPath(path)) continue;
    const value = valueAtPath(event, path);
    if (value) out[name] = value;
  }
  return out;
}

/**
 * THE VALUES AN OPENER READS FROM ONE EVENT (WT136): each declared value at its path, checked against its type, as text. A value
 * that fails its check is left out. The router checks each again against the workflow's own declaration before a run reads it.
 */
export function openerEventValues(opener: Pick<EventOpener, 'eventValues'>, event: unknown): { declared: EventValues; read: Record<string, string> } | undefined {
  const declared = eventValuesOf(opener.eventValues);
  if ('error' in declared || !declared.values) return undefined;
  const read: Record<string, string> = {};
  for (const [name, v] of Object.entries(declared.values)) {
    const typed = typedEventValue(valueAt(event, eventValuePath(name, v)), v);
    if (typed !== undefined) read[name] = typed;
  }
  return { declared: declared.values, read };
}

/** The creator's input an opener fills from one event: each field from its path, else its fixed value. */
export function openerInput(opener: EventOpener, event: unknown): Partial<Record<OpenerField, string>> {
  const out: Partial<Record<OpenerField, string>> = {};
  for (const key of OPENER_FIELDS) {
    const path = opener.fields?.[key];
    const value = path ? valueAtPath(event, path) : opener.values?.[key]?.trim();
    if (value) out[key] = value;
  }
  return out;
}
