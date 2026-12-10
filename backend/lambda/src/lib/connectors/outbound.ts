/**
 * A CONNECTOR'S OUTBOUND EVENTS (SPEC-CONNECTORS FR14; ADR-069 decision 6): what a workflow may send to a vendor, declared by the
 * vendor as named events with typed fields, and nothing else.
 *
 * A field is one of a closed set of types: an enum of declared tokens, a number in a declared range, a boolean, a time, an id of a
 * declared shape, or a reference to a declared store. There is no text type, so nothing a model or a person wrote can ride on a
 * send: a declaration naming any other type is refused (`outboundDeclarationErrors`), and a value outside its field's type is
 * refused before any secret is read (`checkOutboundValues`).
 *
 * Each event names the one field that holds the vendor record it changes (`record`, an id). Its value is the conversation's watched
 * key of the connector's kind and nothing else (the router reads it; the sender confirms a conversation of its classification
 * watches it). Each event names the vendor event its change comes back as (`echo`), so the receiver recognizes the platform's own
 * change and moves nothing (decision 7). An event that changes the vendor record's state is `confirmed`: a workflow sends it only
 * after a person's decision in the same run (WT83).
 *
 * The request each event makes is built here from the typed values alone, on the vendor's one fixed host
 * (`outboundRequest`): no URL, host, path or header comes from a step, a model or a vendor answer.
 *
 * Shared by the deploy-time registry (`lib/config/connectors.ts`), the workflow validator (`event-workflow.ts`), the router and
 * the connector's sender (`connector-sender.ts`), so all of them read one declaration.
 */


/** The closed set of field types. No free text. */
export const OUTBOUND_FIELD_TYPES = ['enum', 'number', 'boolean', 'time', 'id', 'store'] as const;
export type OutboundFieldType = typeof OUTBOUND_FIELD_TYPES[number];

export type OutboundField = (
  | { type: 'enum'; values: readonly string[] }
  | { type: 'number'; min: number; max: number }
  | { type: 'boolean' }
  | { type: 'time' }
  | { type: 'id'; pattern: RegExp }
  | { type: 'store'; store: string }
) & { optional?: true };

export interface OutboundEvent {
  /** The field holding the vendor record the event changes: an `id`, whose value is the conversation's watched key alone. */
  record: string;
  fields: Readonly<Record<string, OutboundField>>;
  /** The vendor event type the change comes back as, which the receiver matches against the send record. */
  echo: string;
  /** The event changes the record's state: a workflow sends it only after a person's decision in the same run. */
  confirmed: boolean;
  /**
   * The event CREATES a vendor record for the asking conversation rather than changing one it watches: its record field is the
   * conversation's own id, so no watched key is read for it, and the vendor's answer names the record it made and its link
   * (`outboundCreated`), which the router records as a watched key of the connector's kind and hands on to the run. Absent: the
   * event changes the record the conversation watches.
   */
  creates?: true;
  /**
   * The event is sent for EVERY record of the connector's kind the conversation watches, not refused where it watches several (Zoom's
   * `end_meeting`: a resolve ends every call the incident opened). Absent: a conversation watching several records sends nothing.
   */
  each?: true;
}

export interface VendorOutbound {
  /** The one origin every request goes to: https, no path. */
  origin: string;
  /** Whether the vendor requires the acting user's address on every request (PagerDuty's `From`), a declared config value. */
  from: 'required' | 'none';
  events: Readonly<Record<string, OutboundEvent>>;
}

/** An enum token and a store name: lowercase letters, digits and hyphens. */
export const OUTBOUND_TOKEN = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** An event name: lowercase letters, digits and underscores. */
export const OUTBOUND_EVENT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** A time, as the platform writes one: ISO 8601 in UTC. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** A store reference: `<store>:<item id>`. */
const STORE_REF = /^([a-z0-9][a-z0-9-]{0,47}):([A-Za-z0-9._-]{1,128})$/;
/** A conversation's channel id, the last segment of its ARN. */
export const CHANNEL_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** An address, for a declared `from`. */
export const OUTBOUND_FROM = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;

// ── PAGERDUTY ────────────────────────────────────────────────────────────────────────────────────

/** A PagerDuty incident id: upper-case letters and digits, as PagerDuty forms one. Never a path segment of anything else. */
export const PAGERDUTY_INCIDENT_ID = /^[A-Z0-9]{6,20}$/;

/** The milestones a note may name (ADR-069 decision 6): a declared enum, never text. */
export const PAGERDUTY_MILESTONES = ['customers-impacted', 'initial-notice-approved', 'root-cause-complete', 'review-complete'] as const;

const incident: OutboundField = { type: 'id', pattern: PAGERDUTY_INCIDENT_ID };

/**
 * PAGERDUTY'S OUTBOUND EVENTS, on its REST API (`https://api.pagerduty.com`): a resolve and an acknowledge (`PUT /incidents/{id}`), and
 * a note naming one declared milestone and the conversation's id (`POST /incidents/{id}/notes`). Each runs as the integration, with
 * the connector's own service secret (ADR-069 decision 12) and the declared `From` address.
 */
export const PAGERDUTY_OUTBOUND: VendorOutbound = {
  origin: 'https://api.pagerduty.com',
  from: 'required',
  events: {
    resolve: { record: 'incident', fields: { incident }, echo: 'incident.resolve', confirmed: true },
    acknowledge: { record: 'incident', fields: { incident }, echo: 'incident.acknowledge', confirmed: true },
    add_note: {
      record: 'incident',
      fields: { incident, milestone: { type: 'enum', values: PAGERDUTY_MILESTONES }, conversation: { type: 'id', pattern: CHANNEL_ID, optional: true } },
      echo: 'incident.annotate',
      confirmed: false,
    },
  },
};

// ── ZOOM ─────────────────────────────────────────────────────────────────────────────────────────

/** Zoom's REST API, the one origin a Zoom send reaches. */
export const ZOOM_API_ORIGIN = 'https://api.zoom.us';
/** Zoom's OAuth token endpoint, fixed: a Server-to-Server OAuth app's access token is asked for here and nowhere else. */
export const ZOOM_TOKEN_URL = 'https://zoom.us/oauth/token';
/** A Zoom user id, as Zoom forms one: letters, digits, `-` and `_`. Never `me`, and never a path segment of anything else. */
export const ZOOM_USER_ID = /^[A-Za-z0-9_-]{16,32}$/;
/** A Zoom meeting id (its number), as Zoom forms one. */
export const ZOOM_MEETING_ID = /^\d{9,12}$/;
/** A Server-to-Server OAuth app's account id, client id and client secret. */
const ZOOM_S2S_ACCOUNT = /^[A-Za-z0-9_-]{6,64}$/;
const ZOOM_S2S_CLIENT = /^[A-Za-z0-9._-]{8,128}$/;
/** A Zoom access token: a JWT-shaped bearer token. */
const ZOOM_ACCESS_TOKEN = /^[A-Za-z0-9._-]{20,4096}$/;
/**
 * A ZOOM JOIN LINK: https, a host that is `zoom.us` or one subdomain of it, the path `/j/<the meeting's number>`, and at most a `pwd`
 * query of token characters. Nothing else Zoom could answer is recorded or said in a conversation.
 */
export const ZOOM_JOIN_URL = /^https:\/\/(?:[a-z0-9-]{1,63}\.)?zoom\.us\/j\/(\d{9,12})\?pwd=[A-Za-z0-9._-]{1,128}$/;
/** A meeting passcode as the sender generates one: ten letters and digits, within Zoom's passcode rules. */
export const ZOOM_PASSCODE = /^[A-Za-z0-9]{10}$/;
/**
 * A MEETING'S TOPIC, AS THE SENDER COMPUTES IT (`zoomMeetingTopic`, `zoom-topic.ts`): an opaque token, never a conversation id. It is
 * checked here by its shape alone, so this module, which the admin console's build also reads, needs no Node `crypto`.
 */
export const ZOOM_TOPIC = /^\[agentechelon\] call=[0-9a-f]{24}$/;

/**
 * ZOOM'S OUTBOUND EVENT, on its REST API: one meeting created for the asking conversation (`create_meeting`,
 * `POST /v2/users/{host user}/meetings`), as the connector's Server-to-Server OAuth app, hosted by the one Zoom user the connector
 * declares (`zoom.hostUserId`). Its one value is the conversation's own id. Zoom answers the meeting's number and its join link,
 * each checked against its shape before anything reads it (`outboundCreated`). Its echo, `meeting.created`, is not subscribed by
 * the Zoom route, which acts on no such event, so no echo is counted for it.
 */
export const ZOOM_OUTBOUND: VendorOutbound = {
  origin: ZOOM_API_ORIGIN,
  from: 'none',
  events: {
    create_meeting: { record: 'conversation', fields: { conversation: { type: 'id', pattern: CHANNEL_ID } }, echo: 'meeting.created', confirmed: false, creates: true },
    // ENDING THE CALL, for everyone in it: a person's decision (confirmed), for the meeting the conversation watches.
    end_meeting: { record: 'meeting', fields: { meeting: { type: 'id', pattern: ZOOM_MEETING_ID } }, echo: 'meeting.ended', confirmed: true, each: true },
  },
};

/**
 * THE MEETING A CREATE ASKS FOR, every setting fixed here and none from a step: an instant meeting (`type` 1), never the host's personal
 * meeting (`use_pmi` off), with a passcode the sender generated for it alone, that only people signed in to Zoom may join
 * (`meeting_authentication`, so a participant carries the Zoom user id a link can name; and only of the declared domains where
 * `joinAuth` is declared), muted on entry, with no registration, joinable before its host (the connector's service user, who never
 * joins), and recorded to Zoom's cloud so Zoom can make the transcript the review is drafted from. Its topic is an opaque token
 * (`zoomMeetingTopic`), with no conversation id and no text anyone wrote.
 */
function zoomMeetingBody(topic: string, passcode: string, joinAuth?: ZoomJoinAuth): Record<string, unknown> {
  return {
    topic,
    // SCHEDULED, STARTING NOW (type 2, no start time): Zoom ignores `meeting_authentication` on an instant meeting (type 1) and answers
    // it off, which the answer check refuses (`outboundCreated`), so an instant meeting would never be created (dev, 2026-12-02).
    type: 2, duration: 60,
    // A PASSCODE OF ITS OWN, generated per meeting by the sender, and required in the join link it answers.
    password: passcode,
    settings: {
      use_pmi: false,
      meeting_authentication: true, join_before_host: true, jbh_time: 0, waiting_room: false, mute_upon_entry: true,
      approval_type: 2, auto_recording: 'cloud',
      // THE DECLARED DOMAINS ALONE, where the connector declares them (the passcode is set either way).
      ...(joinAuth ? { authentication_option: joinAuth.optionId, authentication_domains: joinAuth.domains.join(',') } : {}),
    },
  };
}

/**
 * A ZOOM SERVER-TO-SERVER OAUTH APP'S TOKEN REQUEST, from the connector's service secret alone (a JSON object naming `accountId`,
 * `clientId` and `clientSecret`): a POST to the fixed token endpoint, the app's credentials as HTTP Basic and the account in the form.
 * Undefined where the secret is not of that shape, so a malformed secret asks nothing.
 */
export function zoomTokenRequest(secret: string): { url: string; init: { method: 'POST'; headers: Record<string, string>; body: string } } | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(secret); } catch { return undefined; }
  const s = isObject(parsed) ? parsed : {};
  if (typeof s.accountId !== 'string' || !ZOOM_S2S_ACCOUNT.test(s.accountId)) return undefined;
  if (typeof s.clientId !== 'string' || !ZOOM_S2S_CLIENT.test(s.clientId) || typeof s.clientSecret !== 'string' || !ZOOM_S2S_CLIENT.test(s.clientSecret)) return undefined;
  return {
    url: ZOOM_TOKEN_URL,
    init: {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${s.clientId}:${s.clientSecret}`, 'utf8').toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json',
      },
      body: new URLSearchParams({ grant_type: 'account_credentials', account_id: s.accountId }).toString(),
    },
  };
}

/** The access token in a Zoom token answer, or undefined where it names none of a token's shape. */
export function zoomAccessTokenOf(answer: unknown): string | undefined {
  const t = isObject(answer) ? answer.access_token : undefined;
  return typeof t === 'string' && ZOOM_ACCESS_TOKEN.test(t) ? t : undefined;
}

/** Every built vendor's outbound declaration, by vendor. A vendor absent here sends nothing. */
export const VENDOR_OUTBOUND: Readonly<Record<string, VendorOutbound>> = { pagerduty: PAGERDUTY_OUTBOUND, zoom: ZOOM_OUTBOUND };

/** One request, as the sender makes it: a path on the vendor's fixed origin, and a JSON body built from typed values. */
export interface OutboundRequest { method: 'PUT' | 'POST'; path: string; body: Record<string, unknown> }

/**
 * What a sender gives beyond the values: the Zoom user who hosts what a zoom connector creates, the connector's id (the topic's
 * token), and the passcode it generated for this one meeting.
 */
export interface OutboundSettings { hostUserId?: string; connectorId?: string; passcode?: string; topic?: string; joinAuth?: ZoomJoinAuth }

/**
 * WHO MAY JOIN, beyond being signed in to Zoom (`zoom.joinAuth`): the account's authentication option, by its id, that admits
 * signed-in users of the declared domains alone. Applied to every meeting the connector creates where it is declared.
 */
export interface ZoomJoinAuth { optionId: string; domains: string[] }
/** An authentication option's id, as Zoom forms one, and a domain name. */
export const ZOOM_AUTH_OPTION = /^[A-Za-z0-9_-]{4,64}$/;
export const DOMAIN_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
/** Whether a join restriction is of its shape: an option id, and one to ten domains. */
export function isZoomJoinAuth(v: unknown): v is ZoomJoinAuth {
  const o = isObject(v) ? v : undefined;
  return !!o && typeof o.optionId === 'string' && ZOOM_AUTH_OPTION.test(o.optionId) && Array.isArray(o.domains) && o.domains.length > 0 && o.domains.length <= 10
    && o.domains.every((d) => typeof d === 'string' && DOMAIN_NAME.test(d)) && Object.keys(o).every((k) => k === 'optionId' || k === 'domains');
}

/**
 * THE REQUEST ONE EVENT MAKES, from its checked values alone. The path's one variable is the record id, which matched its declared
 * id shape before this is called, so it cannot carry a separator, a query or a host. A zoom create's path names the connector's
 * declared host user, of Zoom's user id shape, and nothing a step gives.
 */
export function outboundRequest(
  vendor: string, event: string, values: Readonly<Record<string, string | number | boolean>>, settings: OutboundSettings = {},
): OutboundRequest | undefined {
  if (vendor === 'zoom') {
    if (event === 'end_meeting') {
      const meeting = values.meeting;
      return typeof meeting === 'string' && ZOOM_MEETING_ID.test(meeting) ? { method: 'PUT', path: `/v2/meetings/${meeting}/status`, body: { action: 'end' } } : undefined;
    }
    const conversation = values.conversation;
    if (event !== 'create_meeting' || typeof conversation !== 'string' || !CHANNEL_ID.test(conversation)) return undefined;
    if (typeof settings.hostUserId !== 'string' || !ZOOM_USER_ID.test(settings.hostUserId)) return undefined;
    if (typeof settings.passcode !== 'string' || !ZOOM_PASSCODE.test(settings.passcode) || typeof settings.topic !== 'string' || !ZOOM_TOPIC.test(settings.topic)) return undefined;
    if (settings.joinAuth !== undefined && !isZoomJoinAuth(settings.joinAuth)) return undefined;
    return { method: 'POST', path: `/v2/users/${settings.hostUserId}/meetings`, body: zoomMeetingBody(settings.topic, settings.passcode, settings.joinAuth) };
  }
  if (vendor !== 'pagerduty') return undefined;
  const id = values.incident;
  if (typeof id !== 'string' || !PAGERDUTY_INCIDENT_ID.test(id)) return undefined;
  if (event === 'resolve' || event === 'acknowledge') {
    return { method: 'PUT', path: `/incidents/${id}`, body: { incident: { type: 'incident_reference', status: event === 'resolve' ? 'resolved' : 'acknowledged' } } };
  }
  if (event === 'add_note') {
    const milestone = values.milestone;
    if (typeof milestone !== 'string' || !(PAGERDUTY_MILESTONES as readonly string[]).includes(milestone)) return undefined;
    const conversation = typeof values.conversation === 'string' && CHANNEL_ID.test(values.conversation) ? ` conversation=${values.conversation}` : '';
    // KEY=VALUE TOKENS, every one a declared enum token or an id: the note carries no text anyone wrote.
    return { method: 'POST', path: `/incidents/${id}/notes`, body: { note: { content: `[agentechelon] milestone=${milestone}${conversation}` } } };
  }
  return undefined;
}

/** The headers every request to the vendor carries, besides its credential. */
export function outboundHeaders(vendor: string, from: string | undefined): Record<string, string> | undefined {
  if (vendor === 'zoom') return from === undefined ? { Accept: 'application/json', 'Content-Type': 'application/json' } : undefined;
  if (vendor !== 'pagerduty' || !from || !OUTBOUND_FROM.test(from)) return undefined;
  return { Accept: 'application/vnd.pagerduty+json;version=2', 'Content-Type': 'application/json', From: from };
}

/**
 * How the credential is presented: PagerDuty's REST API key as itself, and Zoom's access token (asked for with the service secret,
 * `zoomTokenRequest`) as a bearer token.
 */
export function outboundAuthorization(vendor: string, credential: string): string | undefined {
  if (vendor === 'zoom') return ZOOM_ACCESS_TOKEN.test(credential) ? `Bearer ${credential}` : undefined;
  return vendor === 'pagerduty' && credential ? `Token token=${credential}` : undefined;
}

/** What a creating event made at the vendor: the record's id and the link to it, each of its vendor's shape. */
export interface OutboundCreated { id: string; link: string }

/**
 * THE RECORD A CREATING EVENT MADE, from the vendor's answer, or undefined: for Zoom's `create_meeting`, the meeting's number and its
 * join link, on a Zoom host with the path `/j/<that number>`. The router checks a sender's answer with the same function, so a link of
 * any other host or shape is never recorded or said. Where the sender says what it asked for, the answer must carry it: its passcode,
 * sign-in to join (`meeting_authentication`), and the declared domains' authentication option where `joinAuth` is declared. A meeting
 * Zoom made with any of them dropped (an account default applied instead) is not the one asked for, and its link is never said.
 */
export function outboundCreated(
  vendor: string, event: string, answer: unknown, expect: { passcode?: string; authenticated?: boolean; joinAuth?: ZoomJoinAuth } = {},
): OutboundCreated | undefined {
  if (vendor !== 'zoom' || event !== 'create_meeting' || !isObject(answer)) return undefined;
  // THE MEETING ASKED FOR: where the sender generated a passcode, Zoom's answer carries that one.
  if (expect.passcode !== undefined && answer.password !== expect.passcode) return undefined;
  const settings = isObject(answer.settings) ? answer.settings : {};
  if ((expect.authenticated || expect.joinAuth) && settings.meeting_authentication !== true) return undefined;
  if (expect.joinAuth && settings.authentication_option !== expect.joinAuth.optionId) return undefined;
  const id = typeof answer.id === 'number' && Number.isSafeInteger(answer.id) ? String(answer.id) : typeof answer.id === 'string' ? answer.id : '';
  const link = typeof answer.join_url === 'string' ? answer.join_url : typeof answer.link === 'string' ? answer.link : '';
  if (!ZOOM_MEETING_ID.test(id) || link.length > 512) return undefined;
  const m = ZOOM_JOIN_URL.exec(link);
  return m && m[1] === id ? { id, link } : undefined;
}

/** The id a vendor's answer gives the change it made, where it gives one (a PagerDuty note's id), else undefined. */
export function outboundChangeId(vendor: string, event: string, answer: unknown): string | undefined {
  if (vendor !== 'pagerduty' || event !== 'add_note' || !answer || typeof answer !== 'object') return undefined;
  const id = (answer as { note?: { id?: unknown } }).note?.id;
  return typeof id === 'string' && /^[A-Z0-9]{6,20}$/.test(id) ? id : undefined;
}

// ── CHECKS ───────────────────────────────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * WHY A VENDOR'S OUTBOUND DECLARATION CANNOT BE BUILT, or nothing: an origin that is not https with no path, an event name of
 * another shape, a field of a type outside the closed set (free text above all), an enum with no tokens, a number with no finite
 * range, an id with no shape, a store with no name, a record field that is not a required id, and an event with no echo.
 */
export function outboundDeclarationErrors(vendor: string, decl: unknown): string[] {
  const errs: string[] = [];
  const at = `the ${vendor} outbound declaration`;
  if (!isObject(decl)) return [`${at} is not a declaration`];
  if (typeof decl.origin !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(decl.origin)) errs.push(`${at}: origin is one https origin with no path`);
  if (decl.from !== 'required' && decl.from !== 'none') errs.push(`${at}: from is "required" or "none"`);
  if (!isObject(decl.events) || !Object.keys(decl.events).length) return [...errs, `${at}: declares no event`];
  for (const [name, raw] of Object.entries(decl.events)) {
    const eat = `${at}: event "${name}"`;
    if (!OUTBOUND_EVENT_NAME.test(name)) errs.push(`${eat} is not an event name (lowercase letters, digits and underscores)`);
    if (!isObject(raw)) { errs.push(`${eat} is not an event`); continue; }
    if (typeof raw.echo !== 'string' || !raw.echo) errs.push(`${eat} names no echo, the vendor event its change comes back as`);
    if (typeof raw.confirmed !== 'boolean') errs.push(`${eat} says whether it needs a person's decision (confirmed)`);
    const fields = isObject(raw.fields) ? raw.fields : undefined;
    if (!fields || !Object.keys(fields).length) { errs.push(`${eat} declares no field`); continue; }
    for (const [f, field] of Object.entries(fields)) errs.push(...fieldErrors(`${eat} field "${f}"`, field));
    const record = typeof raw.record === 'string' ? fields[raw.record] : undefined;
    if (!isObject(record) || record.type !== 'id' || record.optional) errs.push(`${eat}: record names a required id field, the vendor record it changes`);
    if (raw.creates !== undefined && raw.creates !== true) errs.push(`${eat}: creates is true or absent`);
    // A CREATING EVENT'S RECORD IS THE ASKING CONVERSATION, and it changes nothing a person decides.
    if (raw.creates === true && !(isObject(record) && record.pattern instanceof RegExp && record.pattern.source === CHANNEL_ID.source)) {
      errs.push(`${eat}: a creating event's record is the asking conversation, an id of a conversation's shape`);
    }
    if (raw.creates === true && raw.confirmed !== false) errs.push(`${eat}: a creating event changes no record, so it is not confirmed`);
  }
  return errs;
}

function fieldErrors(at: string, field: unknown): string[] {
  if (!isObject(field)) return [`${at} is not a field`];
  const type = field.type;
  if (!(OUTBOUND_FIELD_TYPES as readonly unknown[]).includes(type)) {
    return [`${at} is of type "${String(type)}"; a field is one of ${OUTBOUND_FIELD_TYPES.join(', ')}, and never free text`];
  }
  const errs: string[] = [];
  if (field.optional !== undefined && field.optional !== true) errs.push(`${at}: optional is true or absent`);
  if (type === 'enum' && (!Array.isArray(field.values) || !field.values.length || !field.values.every((v) => typeof v === 'string' && OUTBOUND_TOKEN.test(v)))) {
    errs.push(`${at}: an enum declares its tokens, each lowercase letters, digits and hyphens`);
  }
  if (type === 'number' && !(Number.isFinite(field.min) && Number.isFinite(field.max) && (field.min as number) <= (field.max as number))) errs.push(`${at}: a number declares its finite range`);
  if (type === 'id' && !(field.pattern instanceof RegExp && field.pattern.source.startsWith('^') && field.pattern.source.endsWith('$'))) errs.push(`${at}: an id declares its anchored shape`);
  if (type === 'store' && !(typeof field.store === 'string' && OUTBOUND_TOKEN.test(field.store))) errs.push(`${at}: a store reference names its store`);
  return errs;
}

/** Whether one value is exactly of its field's declared type. Nothing is coerced. */
export function fieldAccepts(field: OutboundField, v: unknown): boolean {
  switch (field.type) {
    case 'enum': return typeof v === 'string' && field.values.includes(v);
    case 'number': return typeof v === 'number' && Number.isFinite(v) && v >= field.min && v <= field.max;
    case 'boolean': return typeof v === 'boolean';
    case 'time': return typeof v === 'string' && ISO_TIME.test(v) && Number.isFinite(Date.parse(v));
    case 'id': return typeof v === 'string' && field.pattern.test(v);
    case 'store': { const m = typeof v === 'string' ? STORE_REF.exec(v) : null; return !!m && m[1] === field.store; }
    default: return false;
  }
}

/**
 * THE DECLARED OUTBOUND EVENT, or undefined: a vendor and an event read as own keys of the declarations alone, so a name an object
 * inherits (`constructor`, `toString`, `__proto__`) is no vendor and no event.
 */
export function outboundEventOf(vendor: unknown, event: unknown): OutboundEvent | undefined {
  if (typeof vendor !== 'string' || typeof event !== 'string' || !Object.hasOwn(VENDOR_OUTBOUND, vendor)) return undefined;
  const events = VENDOR_OUTBOUND[vendor].events;
  return Object.hasOwn(events, event) ? events[event] : undefined;
}

/** A value that passed its field's type: a token, an id, a time or a store reference as a string, a number, or a boolean. */
export type OutboundValue = string | number | boolean;

/**
 * THE VALUES OF ONE SEND, CHECKED AGAINST THE EVENT'S DECLARED TYPES, or why not. Every field of the request is declared, every
 * required field is present, and each value is exactly of its type: a declared token, a number in range, a boolean, a UTC time,
 * an id of its shape, or a reference to its declared store. Nothing else is read, and nothing is coerced.
 */
export function checkOutboundValues(vendor: string, event: string, values: unknown): { values: Record<string, OutboundValue> } | { refused: string } {
  const decl = outboundEventOf(vendor, event);
  if (!decl) return { refused: `"${event}" is not an event the ${vendor} connector declares` };
  if (!isObject(values)) return { refused: 'the values are not a map' };
  const out: Record<string, OutboundValue> = {};
  for (const k of Object.keys(values)) if (!Object.prototype.hasOwnProperty.call(decl.fields, k)) return { refused: `"${k}" is not a field of ${event}` };
  for (const [k, field] of Object.entries(decl.fields)) {
    const v = values[k];
    if (v === undefined) {
      if (field.optional) continue;
      return { refused: `${event} needs "${k}"` };
    }
    if (!fieldAccepts(field, v)) return { refused: `"${k}" is outside its declared type (${field.type})` };
    out[k] = v as OutboundValue;
  }
  return { values: out };
}
