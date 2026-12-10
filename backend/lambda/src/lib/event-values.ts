/**
 * AN EVENT'S VALUES (DESIGN-EVENT-TARGETS section 14.2, WT136 and WT137): what a trigger declares its run reads from the event,
 * each a name, a type and an optional path under `$.detail.`, and how each is checked on arrival and where it may be said.
 *
 * What it guarantees:
 *  - ONLY A DECLARED VALUE REACHES A RUN, of its declared type. A value the type check refuses, missing or null is left out, and
 *    the run goes on without it (a template line naming it is dropped).
 *  - A VISITOR'S WORDS ARE FENCED. An `email`, `url` or `text` value is what someone typed into a host's form. None of them decides
 *    an edge; an `email` is never said in a message; a `url` or `text` is said only to the person the run is for, or in their own
 *    own conversation (a `{person}` pattern) (`fencedForSend`). The fence travels with the run's values (`VALUE_FENCE`), so a continuation keeps it.
 *  - A VALUE NEVER NAMES A GRANT. The reserved names (`RESERVED_EVENT_VALUES`) are the run's own and are never taken.
 */
import { checkUrlShape } from './url-shape.js';
import { VALUE_NAME, typedScalar, type ScalarType } from './typed-scalar.js';
import type { SourceLookup, VariableSource } from './variables.js';

/** The types an event value may be: a hand-off field's, then the three a host's form adds. */
export const EVENT_VALUE_TYPES = ['number', 'enum', 'boolean', 'time', 'id', 'email', 'url', 'text'] as const;
export type EventValueType = typeof EVENT_VALUE_TYPES[number];
/** The types whose value someone typed: never an edge's condition, said only where `fencedForSend` allows. */
export const FENCED_VALUE_TYPES: readonly EventValueType[] = ['email', 'url', 'text'];
export type FencedValueType = 'email' | 'url' | 'text';
export const MAX_EVENT_VALUES = 8;
export const MAX_TEXT_VALUE = 2000;
export const MAX_EMAIL_VALUE = 254;
const MAX_ENUM_VALUES = 32;
const ENUM_VALUE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** A path a value is read at: a plain path under the event's `detail`. */
const VALUE_PATH = /^\$\.detail(\.[A-Za-z_][A-Za-z0-9_-]{0,63}){1,6}$/;
/** The shape the claim path checks an address against (`guest-upgrade.ts`). */
const EMAIL = /^[^\s@"\\]{1,64}@[^\s@"\\]{1,190}\.[^\s@"\\]{2,}$/;
/** The run value that carries the fence: which values are fenced, and whose they are. Reserved, so no declaration takes it. */
export const VALUE_FENCE = 'valueFence';
/** How a condition names a value the event carried. */
export const EVENT_VALUE_PREFIX = 'event:';
/** How a condition names a value a declared function answered (WT138). */
export const ACTION_VALUE_PREFIX = 'action:';

/** The run's own values, every name a fact or hand-off writes, and the fence, which a declared value never takes. */
export const RESERVED_EVENT_VALUES: readonly string[] = ['source', 'detailType', 'resource', 'key', 'label', 'person', 'at', 'rule', 'conversation', 'task', VALUE_FENCE];

export interface EventValue { type: EventValueType; values?: string[]; path?: string }
export type EventValues = Record<string, EventValue>;

/** A trigger's declared values, or why they are refused. Absent or empty is none. */
export function eventValuesOf(raw: unknown, opts: { max?: number } = {}): { values: EventValues | undefined } | { error: string } {
  if (raw === undefined || raw === null) return { values: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'values maps a value\'s name to its type' };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.length) return { values: undefined };
  const max = opts.max ?? MAX_EVENT_VALUES;
  if (entries.length > max) return { error: `a trigger declares at most ${max} values` };
  const values: EventValues = {};
  for (const [name, spec] of entries) {
    if (!VALUE_NAME.test(name) || RESERVED_EVENT_VALUES.includes(name)) return { error: `values.${name} is not a value name a workflow may take` };
    const s = spec && typeof spec === 'object' ? spec as Record<string, unknown> : {};
    if (!(EVENT_VALUE_TYPES as readonly unknown[]).includes(s.type) || Object.keys(s).some((k) => k !== 'type' && k !== 'values' && k !== 'path')) {
      return { error: `values.${name} is one of ${EVENT_VALUE_TYPES.join(', ')}` };
    }
    if (s.path !== undefined && !(typeof s.path === 'string' && VALUE_PATH.test(s.path))) return { error: `values.${name}.path is a plain path under $.detail.` };
    const path = typeof s.path === 'string' ? { path: s.path } : {};
    if (s.type === 'enum') {
      if (!(Array.isArray(s.values) && s.values.length && s.values.length <= MAX_ENUM_VALUES && s.values.every((v) => typeof v === 'string' && ENUM_VALUE.test(v)))) {
        return { error: `values.${name} lists the enum's values` };
      }
      values[name] = { type: 'enum', values: [...s.values as string[]], ...path };
    } else {
      if (s.values !== undefined) return { error: `values.${name} lists values only for an enum` };
      values[name] = { type: s.type as EventValueType, ...path };
    }
  }
  return { values };
}

/** The path a declared value is read at: its own, else the top-level field of its name. */
export const eventValuePath = (name: string, value: EventValue): string => value.path ?? `$.detail.${name}`;

/** One value checked against its declaration, as the text a run holds, or undefined when it does not pass. */
export function typedEventValue(raw: unknown, value: EventValue): string | undefined {
  switch (value.type) {
    case 'email': {
      if (typeof raw !== 'string') return undefined;
      const v = raw.trim().toLowerCase();
      return v.length <= MAX_EMAIL_VALUE && EMAIL.test(v) ? v : undefined;
    }
    case 'url': {
      if (typeof raw !== 'string') return undefined;
      const checked = checkUrlShape(raw.trim());
      return 'url' in checked ? checked.url.toString() : undefined;
    }
    case 'text': {
      if (typeof raw !== 'string') return undefined;
      // Control characters are stripped and newlines kept as spaces; the cap cuts, as a shortened sentence still reads.
      const v = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, MAX_TEXT_VALUE);
      return v || undefined;
    }
    default: {
      const v = typedScalar(raw, value.type as ScalarType, value.values);
      return v !== undefined ? String(v) : undefined;
    }
  }
}

/** Read a JSON path (`$.detail.a.b`) from an event; undefined where any step is missing. */
export function valueAt(event: unknown, path: string): unknown {
  let at: unknown = event;
  for (const part of path.replace(/^\$\.?/, '').split('.').filter(Boolean)) {
    if (!at || typeof at !== 'object') return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

/** WHOSE THE FENCED VALUES ARE, and which they are, as the run carries it. */
export interface ValueFence {
  /** The person the values came from, as an AppInstanceUser ARN, where the trigger names one. */
  owner?: string;
  /** True where the run's conversation is that person's own own conversation (a `{person}` pattern), so its room may read them. */
  ownRoom?: boolean;
  /** Each fenced value's name and type. */
  names: Record<string, FencedValueType>;
  /** Set where the carried fence did not parse: every value a form could have supplied is withheld. */
  unreadable?: true;
}

/** The fence over a set of checked values: undefined where none is fenced. */
export function fenceOf(declared: EventValues | undefined, read: Record<string, string>, who: { owner?: string; ownRoom?: boolean } = {}): ValueFence | undefined {
  const names: Record<string, FencedValueType> = {};
  for (const [name, v] of Object.entries(declared ?? {})) {
    if (name in read && FENCED_VALUE_TYPES.includes(v.type)) names[name] = v.type as FencedValueType;
  }
  if (!Object.keys(names).length) return undefined;
  return { names, ...(who.owner ? { owner: who.owner } : {}), ...(who.ownRoom ? { ownRoom: true } : {}) };
}

/**
 * THE VALUES A RUN RECEIVES FROM ONE EVENT: each declared value read at its path and checked against its type, and the fence over
 * them under `VALUE_FENCE`. The run's own values are set after these by the caller, so none is taken.
 */
export function receivedEventValues(declared: EventValues | undefined, read: (name: string, value: EventValue) => unknown, who: { owner?: string; ownRoom?: boolean } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(declared ?? {})) {
    const v = typedEventValue(read(name, value), value);
    if (v !== undefined) out[name] = v;
  }
  const fence = fenceOf(declared, out, who);
  return fence ? { ...out, [VALUE_FENCE]: JSON.stringify(fence) } : out;
}

/** The fence a run's values carry, or undefined. A fence that does not parse fences every value it could name: none is said. */
export function fenceIn(values: Record<string, string> | undefined): ValueFence | undefined {
  const raw = values?.[VALUE_FENCE];
  if (!raw) return undefined;
  try {
    const f = JSON.parse(raw) as ValueFence;
    if (f && typeof f === 'object' && f.names && typeof f.names === 'object') return f;
  } catch { /* fall through */ }
  return { names: {}, unreadable: true };
}

/**
 * THE VALUES ONE SEND MAY SAY (WT137): an `email` never; a `url` or `text` only to the person the values came from, addressed to
 * them alone, or in their own own conversation (a `{person}` pattern). Every other fenced value is left out, so its line is dropped. The fence
 * itself is never said. An unparseable fence leaves out every value it might have named: the values a declaration could fence are
 * not known, so the send says only the run's own values.
 */
export function fencedForSend(values: Record<string, string>, send: { to: readonly string[] }): Record<string, string> {
  const raw = values[VALUE_FENCE];
  if (!raw) return values;
  const fence = fenceIn(values)!;
  const { [VALUE_FENCE]: _fence, ...rest } = values;
  // The fence did not parse: say nothing a form could have supplied. Only the run's own reserved values remain.
  if (fence.unreadable) return Object.fromEntries(Object.entries(rest).filter(([n]) => RESERVED_EVENT_VALUES.includes(n)));
  const toOwner = !!fence.owner && send.to.length === 1 && send.to[0] === fence.owner;
  const inOwnRoom = !!fence.owner && fence.ownRoom === true && send.to.length === 0;
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(rest)) {
    const type = fence.names[name];
    if (!type) { out[name] = v; continue; }
    if (type === 'email') continue;
    if (toOwner || inOwnRoom) out[name] = v;
  }
  return out;
}

/** True where a value of the run is fenced: an edge never decides on one (WT137). */
export const isFencedValue = (values: Record<string, string> | undefined, name: string): boolean => {
  const fence = fenceIn(values);
  return !!fence && (fence.unreadable === true || name in fence.names);
};

/** Every value a run holds with the fenced ones taken out, and the fence itself: what leaves the conversation never carries them. */
export function withoutFencedValues(values: Record<string, string>): Record<string, string> {
  if (!values[VALUE_FENCE]) return values;
  const fence = fenceIn(values)!;
  const { [VALUE_FENCE]: _fence, ...rest } = values;
  if (fence.unreadable) return Object.fromEntries(Object.entries(rest).filter(([n]) => RESERVED_EVENT_VALUES.includes(n)));
  return Object.fromEntries(Object.entries(rest).filter(([n]) => !(n in fence.names)));
}

/**
 * THE TYPES WHOSE VALUE MAY DECIDE AN EDGE (WT137): a value the form chose from a closed set, or a number or a yes-or-no, each
 * type-checked so it carries no words. A time, an id and every fenced type are said, never decided on.
 */
export const DECIDING_VALUE_TYPES: readonly EventValueType[] = ['enum', 'boolean', 'number'];

/**
 * THE SOURCES A WORKFLOW'S DECLARED VALUES ADD (`receives`): each `event:<name>`, at the workflow's own event. A deciding type is
 * `closed-enum` trust; every other is `member`, so validation refuses a condition on it. A fenced value describes the person it
 * came from, so a template may say it only to them (decision 7).
 */
export function receivedValueSources(receives: EventValues | undefined, event: string, prefix = EVENT_VALUE_PREFIX): Record<string, VariableSource> {
  const out: Record<string, VariableSource> = {};
  for (const [name, v] of Object.entries(receives ?? {})) {
    const source = `${prefix}${name}`;
    out[source] = {
      source,
      type: v.type === 'enum' ? 'enum' : v.type === 'boolean' ? 'boolean' : v.type === 'number' ? 'number' : 'string',
      trust: DECIDING_VALUE_TYPES.includes(v.type) ? 'closed-enum' : 'member',
      describesPerson: FENCED_VALUE_TYPES.includes(v.type),
      availability: 'always',
      events: [event],
      ...(v.values ? { values: Object.freeze([...v.values]) } : {}),
      insertAs: v.type === 'text' ? 'longText' : v.type === 'url' ? 'link' : v.type === 'number' ? 'count' : 'text',
      origin: prefix === ACTION_VALUE_PREFIX
        ? 'the answer a declared function returned, checked against the deployment\'s and the step\'s declarations (DESIGN-EVENT-TARGETS section 14.3)'
        : 'the event the workflow\'s trigger received, checked against the trigger\'s declaration (DESIGN-EVENT-TARGETS section 14.2)',
    };
  }
  return out;
}

/** A lookup that also answers the workflow's declared values, which never shadow a platform source. */
export function withReceivedValues(lookup: SourceLookup, receives: EventValues | undefined, event: string, prefix = EVENT_VALUE_PREFIX): SourceLookup {
  if (!receives || !Object.keys(receives).length) return lookup;
  const own = receivedValueSources(receives, event, prefix);
  return (name: string) => lookup(name) ?? own[name];
}

/** The values a run's conditions read from what it received: each deciding value present, as its type. Fenced values never. */
export function receivedGateValues(receives: EventValues | undefined, values: Record<string, string> | undefined, prefix = EVENT_VALUE_PREFIX): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [name, v] of Object.entries(receives ?? {})) {
    const raw = values?.[name];
    if (raw === undefined || !DECIDING_VALUE_TYPES.includes(v.type) || isFencedValue(values, name)) continue;
    const typed = typedEventValue(raw, v);
    if (typed === undefined) continue;
    out[`${prefix}${name}`] = v.type === 'number' ? Number(typed) : v.type === 'boolean' ? typed === 'true' : typed;
  }
  return out;
}

/**
 * THE VALUES A `conversation-opened` RUN RECEIVES FROM ITS OPENER (WT136): each value both the opener declared and the workflow
 * declares it `receives`, of the same type, checked again against the workflow's declaration. The fence names the person the
 * conversation is for, and their own room where the type keeps one conversation per person.
 */
export function openedValues(
  receives: EventValues | undefined,
  received: { declared?: unknown; read?: unknown } | undefined,
  person: string,
  ownRoom: boolean,
): Record<string, string> {
  if (!receives || !received || typeof received !== 'object') return {};
  const declared = eventValuesOf(received.declared);
  if ('error' in declared || !declared.values) return {};
  const read = received.read && typeof received.read === 'object' ? received.read as Record<string, unknown> : {};
  const alike: EventValues = {};
  for (const [name, v] of Object.entries(receives)) {
    const theirs = declared.values[name];
    if (theirs && theirs.type === v.type) alike[name] = v;
  }
  return receivedEventValues(alike, (name) => read[name], { owner: person, ...(ownRoom ? { ownRoom: true } : {}) });
}

/**
 * A DECLARED FUNCTION'S ANSWER, ADDED TO THE RUN'S VALUES (WT138): each field the declaration names, checked against its type; anything
 * else is dropped. A fenced answer joins the run's fence under the same owner, so a `text` answer is said only where a `text` event
 * value would be.
 */
export function withAnswerValues(values: Record<string, string>, declared: EventValues, answer: unknown): Record<string, string> {
  const a = answer && typeof answer === 'object' && !Array.isArray(answer) ? answer as Record<string, unknown> : {};
  const checked: Record<string, string> = {};
  for (const [name, v] of Object.entries(declared)) {
    const typed = typedEventValue(a[name], v);
    if (typed !== undefined) checked[name] = typed;
  }
  const prior = fenceIn(values);
  const added = fenceOf(declared, checked);
  const out: Record<string, string> = { ...values, ...checked };
  if (prior?.unreadable) return out;
  if (added || prior) {
    const fence: ValueFence = {
      names: { ...(prior?.names ?? {}), ...(added?.names ?? {}) },
      ...(prior?.owner ? { owner: prior.owner } : {}),
      ...(prior?.ownRoom ? { ownRoom: true } : {}),
    };
    out[VALUE_FENCE] = JSON.stringify(fence);
  }
  return out;
}

/** The fields both declarations name with the same type (an enum's values within the other's): what a step may read of an answer. */
export function alikeValues(ours: EventValues | undefined, theirs: EventValues | undefined): EventValues {
  const out: EventValues = {};
  for (const [name, v] of Object.entries(ours ?? {})) {
    const t = theirs?.[name];
    if (t && t.type === v.type && (v.type !== 'enum' || (v.values ?? []).every((x) => t.values?.includes(x)))) out[name] = v;
  }
  return out;
}
