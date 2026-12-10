/**
 * A WORKFLOW STEP THAT SENDS ONE DECLARED, TYPED EVENT TO A CONNECTOR'S VENDOR (`notify`; SPEC-CONNECTORS FR14; ADR-069 decision 6).
 *
 *   notify: { connector: 'pagerduty', event: 'pagerduty.add_note', values: { incident: 'key', milestone: { is: 'review-complete' } } }
 *
 * The event is named `<vendor>.<event>`, so the version is checked against the vendor's declaration (`VENDOR_OUTBOUND`) when it is
 * stored, whatever the deployment declares; the router checks again that the named connector is of that vendor and sends it, and the
 * sender checks a third time. Each value comes from one of three sources, and none is text:
 *  - `key`: the conversation's watched key of the connector's kind, which only the platform records from a confirmed fact. It is the
 *    one source of the event's record field, and the record field takes no other.
 *  - `conversation`: the id of the conversation whose key is read, for an id field of a conversation's shape.
 *  - `{ is: <value> }`: a value written in the version, which must be exactly of its field's declared type (an enum token, a number in
 *    range, a boolean, an id of its shape, a store reference).
 * `from: 'opener'` reads the key of the conversation that opened this one (its parent link), where the record is watched there.
 *
 * AN EVENT THAT CHANGES THE VENDOR RECORD'S STATE (`confirmed`) FOLLOWS A PERSON'S DECISION (WT83): the step is reached only from the
 * success or resolve edge of a task a person works, and at run time the router sends it only where that task's own log shows a
 * person's press made its last move, never a connector fact or the runtime. Its outcome (`sent`, `refused`, `unconfirmed`) is recorded
 * on the run, and the run goes on by its edge either way: a send never holds the incident.
 *
 * Pure: no AWS call. The router sends (`sendConnectorEvent`, `router/workflow-runs.ts`), and the sender holds the secret.
 */
import { CHANNEL_ID, VENDOR_OUTBOUND, fieldAccepts, type OutboundEvent } from './connectors/outbound.js';

export type NotifyValueSource = 'key' | 'conversation' | { is: string | number | boolean };

export interface NotifyStep {
  /** The connector's id, as the deployment declares it. */
  connector: string;
  /** `<vendor>.<event>`, an outbound event the vendor declares. */
  event: string;
  values: Record<string, NotifyValueSource>;
  /** Whose watched key names the record: the run's own conversation (absent), or the one that opened it. */
  from?: 'opener';
}

/** The most vendor events one send step sends after it is said (`send.then`). */
export const MAX_SEND_THEN = 3;

/**
 * WHY A SEND STEP'S VENDOR EVENTS (`then`) ARE REFUSED: 1 to `MAX_SEND_THEN` events, each checked as a notify step of its own at the
 * send's place (so a confirmed one follows the same person's press the send does), none of which creates a record.
 */
export function sendThenErrors(raw: unknown, at: string, states: Record<string, unknown>, key: string, initial: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_SEND_THEN) return [`${at} lists 1 to ${MAX_SEND_THEN} vendor events`];
  // ONE SEND OF AN EVENT TO A CONNECTOR PER STEP: a send is identified by its connector, its run, its step and its event
  // (`sendIdOf`, `connector-sender.ts`), so a second item naming the same pair would be taken for the first and never sent.
  const seen = new Set<string>();
  const duplicates = raw.flatMap((item, i) => {
    if (!isObject(item)) return [];
    const pair = `${String(item.connector)}|${String(item.event)}`;
    if (seen.has(pair)) return [`${at}[${i}] sends ${String(item.event)} to ${String(item.connector)} again; a step sends each event to a connector once`];
    seen.add(pair);
    return [];
  });
  return [...duplicates, ...raw.flatMap((item, i) => (isObject(item) && notifyEventOf(item.event)?.decl.creates
    ? [`${at}[${i}]: an event that creates a record is a notify step of its own, whose link the run is handed`]
    : notifyStepErrors(item, `${at}[${i}]`, states, key, initial)))];
}

export const NOTIFY_SENT = 'sent' as const;
export const NOTIFY_REFUSED = 'refused' as const;
/** A confirmed event whose preceding task was not moved by a person's press: nothing is sent. */
export const NOTIFY_UNCONFIRMED = 'unconfirmed' as const;
export type NotifyOutcome = typeof NOTIFY_SENT | typeof NOTIFY_REFUSED | typeof NOTIFY_UNCONFIRMED;
/**
 * A CREATING EVENT SENT (`creates`, Zoom's `create_meeting`): the record the vendor made is now a watched key of the conversation, and
 * its link, of the vendor's shape (`outboundCreated`), is the run value a following send names (`meeting_link`).
 */
export interface NotifyCreated { outcome: typeof NOTIFY_SENT; link: string }
export type NotifyResult = NotifyOutcome | NotifyCreated;

const CONNECTOR_ID = /^[a-z][a-z0-9-]{0,31}$/;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The vendor and its declared event a step names, or undefined. */
export function notifyEventOf(event: unknown): { vendor: string; name: string; decl: OutboundEvent } | undefined {
  if (typeof event !== 'string') return undefined;
  const dot = event.indexOf('.');
  const vendor = event.slice(0, dot);
  const name = event.slice(dot + 1);
  const decl = dot > 0 ? VENDOR_OUTBOUND[vendor]?.events[name] : undefined;
  return decl ? { vendor, name, decl } : undefined;
}

/** Whether a task step's worker is a person (a role a person holds, or a person reference), never an assistant. */
function workedByPerson(task: unknown): boolean {
  const by = isObject(task) ? task.by : undefined;
  if (typeof by === 'string') return ['subject', 'joined', 'requester'].includes(by);
  return isObject(by) && (typeof by.participantRole === 'string' || typeof by.people === 'string');
}

/** Every step that reaches `target`, with the edge it reaches it by. */
function predecessorsOf(states: Record<string, unknown>, target: string): Array<{ step: string; edge: string }> {
  const out: Array<{ step: string; edge: string }> = [];
  const targets = (e: unknown): string[] => (typeof e === 'string' ? [e] : Array.isArray(e) ? e.flatMap((x) => (isObject(x) && typeof x.to === 'string' ? [x.to] : [])) : []);
  for (const [step, def] of Object.entries(states)) {
    if (!isObject(def)) continue;
    for (const edge of ['onSuccess', 'onFailure', 'onDeadline']) if (targets(def[edge]).includes(target)) out.push({ step, edge });
    if (isObject(def.task) && def.task.movesTo === target) out.push({ step, edge: 'movesTo' });
  }
  return out;
}

/**
 * WHETHER A STEP IS REACHED ONLY BY A PERSON'S DECISION: every step before it is the success or resolve edge of a task a person works,
 * or a send (`notify`) taken either way that is itself reached only so, so two sends in a row after one press both follow that press.
 */
function reachedByPersonDecision(states: Record<string, unknown>, key: string, initial: unknown, seen: Set<string> = new Set(), pressedStart = false): boolean {
  // A WORKFLOW A PERSON'S PRESS STARTED (`task-pressed`) begins at that decision: its first step, and sends after it, follow it.
  if (key === initial) return pressedStart;
  if (seen.has(key)) return false;
  seen.add(key);
  const before = predecessorsOf(states, key);
  return before.length > 0 && before.every(({ step, edge }) => {
    const def = isObject(states[step]) ? (states[step] as Record<string, unknown>) : undefined;
    if (!def) return false;
    if (isObject(def.notify)) return (edge === 'onSuccess' || edge === 'onFailure') && reachedByPersonDecision(states, step, initial, new Set(seen), pressedStart);
    return (edge === 'onSuccess' || edge === 'movesTo') && workedByPerson(def.task);
  });
}

/**
 * WHY A `notify` STEP IS REFUSED AS WRITTEN, or nothing: an event its vendor does not declare, a value of no source or outside its
 * field's type, a record field read from anything but the watched key, a missing required field, and a confirmed event reached by
 * anything but the success or resolve edge of a task a person works.
 */
export function notifyStepErrors(raw: unknown, at: string, states: Record<string, unknown>, key: string, initial: unknown, opts: { pressedStart?: boolean } = {}): string[] {
  if (!isObject(raw)) return [`${at} is { connector, event, values }`];
  const errs: string[] = [];
  for (const k of Object.keys(raw)) if (!['connector', 'event', 'values', 'from'].includes(k)) errs.push(`${at}.${k} is not a notify field`);
  if (typeof raw.connector !== 'string' || !CONNECTOR_ID.test(raw.connector)) errs.push(`${at}.connector names a declared connector by its id`);
  if (raw.from !== undefined && raw.from !== 'opener') errs.push(`${at}.from is "opener" or absent`);
  const ev = notifyEventOf(raw.event);
  if (!ev) return [...errs, `${at}.event names an outbound event a vendor declares, as <vendor>.<event> (${Object.entries(VENDOR_OUTBOUND).flatMap(([v, d]) => Object.keys(d.events).map((e) => `${v}.${e}`)).join(', ')})`];
  const values = isObject(raw.values) ? raw.values : undefined;
  if (!values) return [...errs, `${at}.values maps each field of ${String(raw.event)} to its source`];
  // A CREATING EVENT'S RECORD IS THE RUN'S OWN CONVERSATION, never the one that opened it.
  if (ev.decl.creates && raw.from !== undefined) errs.push(`${at}.from: ${String(raw.event)} creates a record for the run's own conversation, so it takes no from`);
  for (const [field, src] of Object.entries(values)) {
    const decl = ev.decl.fields[field];
    if (!decl) { errs.push(`${at}.values.${field} is not a field of ${String(raw.event)}`); continue; }
    if (field === ev.decl.record && ev.decl.creates) {
      if (src !== 'conversation') errs.push(`${at}.values.${field} is the conversation the event creates a record for, read as "conversation" alone`);
      continue;
    }
    if (field === ev.decl.record) {
      if (src !== 'key') errs.push(`${at}.values.${field} is the record the event changes, read from the conversation's watched key alone ("key")`);
      continue;
    }
    if (src === 'key') errs.push(`${at}.values.${field}: only the record field (${ev.decl.record}) is read from the watched key`);
    else if (src === 'conversation') {
      if (decl.type !== 'id' || decl.pattern.source !== CHANNEL_ID.source) errs.push(`${at}.values.${field}: "conversation" fills an id field of a conversation's shape alone`);
    } else if (isObject(src) && Object.keys(src).length === 1 && 'is' in src) {
      if (!fieldAccepts(decl, src.is)) errs.push(`${at}.values.${field}.is is outside its declared type (${decl.type})`);
    } else errs.push(`${at}.values.${field} is "key", "conversation" or { is: <value> }`);
  }
  for (const [field, decl] of Object.entries(ev.decl.fields)) if (!decl.optional && values[field] === undefined) errs.push(`${at}.values names ${field}, which ${String(raw.event)} requires`);
  if (ev.decl.confirmed && !reachedByPersonDecision(states, key, initial, new Set(), !!opts.pressedStart)) {
    errs.push(`${at}: ${String(raw.event)} changes the vendor record, so it is reached only from the success or resolve edge of a task a person works, or begins a workflow a person's press starts (WT83)`);
  }
  return errs;
}

/** The step's values from their sources: the record from the watched key, the conversation's id, and the version's own values. */
export function notifyValuesOf(def: NotifyStep, key: string, conversationId: string): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [field, src] of Object.entries(def.values)) {
    if (src === 'key') out[field] = key;
    else if (src === 'conversation') out[field] = conversationId;
    else if (isObject(src) && 'is' in src) out[field] = src.is;
  }
  return out;
}
