/**
 * The widget's build configuration, read from its own `.env` (written by
 * `backend/scripts/gen-frontend-env.mjs` when `widget` is a declared capability).
 *
 * The person API base, the region and the app instance come from `@ae/shared/platform/config`, the one
 * reader every client uses, so the widget can never call a different instance than the chat app.
 * What is the widget's alone is here: what it needs to start a guest, and which origins may post it a
 * host assertion.
 */

/** The captcha site key the widget loads at guest start, or '' when the deployment declares no guest issuer. */
export function guestCaptchaSiteKey(): string {
  return String(import.meta.env.VITE_GUEST_CAPTCHA_SITE_KEY || '').trim();
}

/** The privacy-notice version the widget shows before the first message and sends with guest start. */
export function guestNoticeVersion(): string {
  return String(import.meta.env.VITE_GUEST_NOTICE_VERSION || '').trim();
}

/** Whether this deployment offers a guest start: a guest issuer is declared, so its site key and notice are set. */
export function guestStartOffered(): boolean {
  return Boolean(guestCaptchaSiteKey() && guestNoticeVersion());
}

/**
 * The origins a host assertion may be posted from: every `allowedOrigins` the registry's
 * `host-assertion` entries declare. Exact origins only (scheme, host and port), compared as strings,
 * never as prefixes or patterns. Read at call time, so a test that stubs the env sees its stub.
 */
export function assertionHosts(): ReadonlySet<string> {
  return new Set(
    String(import.meta.env.VITE_WIDGET_ASSERTION_HOSTS || '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
}

/**
 * The pages that may frame the widget (`VITE_WIDGET_EMBED_HOSTS`, the origins its `frame-ancestors` admits). A first turn
 * from the host's `open` is sent only when the frame's parent is one of them.
 */
export function embedHosts(): ReadonlySet<string> {
  return new Set(
    String(import.meta.env.VITE_WIDGET_EMBED_HOSTS || '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
}

/**
 * The origins a signed-in person's token may be posted from (`signIn.ts`): exact origins, compared as whole
 * strings, the same rule as `assertionHosts`. Empty means this deployment admits no signed-in host, and
 * every posted token is refused. Read at call time, so a test that stubs the env sees its stub.
 */
export function signInHosts(): ReadonlySet<string> {
  return new Set(
    String(import.meta.env.VITE_WIDGET_SIGN_IN_HOSTS || '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  );
}

/**
 * HOW A VISIT BECOMES AN ACCOUNT, as this deployment offers it: the upgrade paths the visitor's
 * conversation type declares (`VITE_GUEST_UPGRADE_PATHS`, the `GuestUpgradePaths` output), and only when
 * the widget knows the chat app a visitor signs in at (`VITE_GUEST_SIGN_IN_URL`). `bind` is path A (a new
 * account takes the visit over), `claim` is path B (a registration an existing account claims).
 */
export function guestUpgradePaths(): ReadonlySet<'bind' | 'claim'> {
  if (!guestSignInUrl()) return new Set();
  return new Set(
    String(import.meta.env.VITE_GUEST_UPGRADE_PATHS || '')
      .split(',')
      .map((p) => p.trim())
      .filter((p): p is 'bind' | 'claim' => p === 'bind' || p === 'claim'),
  );
}

/** The chat app a visitor signs in at, whose sign-in carries the visit over, or '' when the build names none. */
export function guestSignInUrl(): string {
  const raw = String(import.meta.env.VITE_GUEST_SIGN_IN_URL || '').trim();
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.hostname === 'localhost' ? raw.replace(/\/$/, '') : '';
  } catch {
    return '';
  }
}

/**
 * THE HOST'S DECLARED CONTACT ROUTE: where a visitor goes when the assistant is paused or unavailable. The
 * host passes it to the loader (`contact`, an `https:`, `mailto:` or `tel:` URL), which frames it as
 * `?contact=`. Anything else is dropped, so the frame never links a `javascript:` URL a page put there.
 */
export function contactRoute(search: string = typeof window === 'undefined' ? '' : window.location.search): string | null {
  const raw = new URLSearchParams(search).get('contact');
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return ['https:', 'mailto:', 'tel:'].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * WHAT THIS DEPLOYMENT DECLARES ABOUT ITS CONVERSATIONS AND FORMS, from `deploy.config.json`
 * (`widgetConversationCategories`, `widgetContactKinds`), written to the widget's `.env` as JSON by
 * `backend/scripts/gen-frontend-env.mjs`, which refuses a malformed declaration. The widget reads them
 * defensively as well: an entry that does not have the declared shape is dropped, so a hand-edited `.env`
 * can only remove a category or a kind, never break the list or a form. With nothing declared the list is
 * one section of every conversation and the contact form is the `general` one.
 */

/** Copy a deployment declares, by language tag (`{ "en": "Support", "fr": "Assistance" }`). */
export type DeclaredText = Readonly<Record<string, string>>;

/** A Metadata value a category matches: one field equal to a value, or to any of a list of values, or present at all. */
export type MetadataScalar = string | number | boolean;

export interface ConversationCategoryDeclaration {
  /** The section's id, `[a-z][a-z0-9-]*`. `conversations` is the default section: declared without `match`, it places and names it. */
  id: string;
  match?: { field: string; equals?: MetadataScalar | readonly MetadataScalar[]; present?: true };
  /** A conversation this category matches is not drawn in the list (an administrator still sees it among every membership). */
  hide?: boolean;
  label?: DeclaredText;
}

/** A field of the contact form. The registration route always needs `name` and `email`. */
export type ContactField = 'name' | 'role' | 'email' | 'phone' | 'company' | 'note';

export interface ContactKindDeclaration {
  /** The kind's id, `[a-z][a-z0-9-]*`, as the platform writes it on a message (`contactForm`, `<!--SHOW_CONTACT_FORM:id-->`). */
  id: string;
  /** Fields required beside `name` and `email`. */
  required: readonly ContactField[];
  /** The form's title and field labels for this kind; a field with none keeps the widget's own label. */
  labels: Partial<Record<ContactField | 'title', DeclaredText>>;
}

/** The section every conversation no declared category matches is drawn in. */
export const DEFAULT_CATEGORY = 'conversations';
/** The contact form a message gets when it names no kind, or a kind this deployment does not declare. */
export const GENERAL_CONTACT_KIND = 'general';

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CONTACT_FIELDS: readonly ContactField[] = ['name', 'role', 'email', 'company', 'note'];
const EXTRA_REQUIRED: readonly ContactField[] = ['role', 'company', 'note'];

function jsonList(raw: unknown): unknown[] {
  try {
    const parsed: unknown = JSON.parse(String(raw || '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isScalar = (v: unknown): v is MetadataScalar => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function declaredText(v: unknown): DeclaredText | undefined {
  if (!isRecord(v)) return undefined;
  const out = Object.fromEntries(Object.entries(v).filter(([lang, text]) => /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang) && typeof text === 'string' && text.trim()));
  return Object.keys(out).length ? (out as DeclaredText) : undefined;
}

function categoryOfEntry(v: unknown): ConversationCategoryDeclaration | null {
  if (!isRecord(v) || typeof v.id !== 'string' || !ID.test(v.id)) return null;
  const label = declaredText(v.label);
  if (v.match === undefined) {
    return v.id === DEFAULT_CATEGORY ? { id: v.id, ...(label ? { label } : {}) } : null;
  }
  const m = v.match;
  if (!isRecord(m) || typeof m.field !== 'string' || !FIELD.test(m.field)) return null;
  const equals = Array.isArray(m.equals) ? (m.equals.every(isScalar) && m.equals.length ? m.equals : null) : m.equals === undefined || isScalar(m.equals) ? m.equals : null;
  if (equals === null || (equals === undefined) === (m.present !== true)) return null;
  return {
    id: v.id,
    match: { field: m.field, ...(equals !== undefined ? { equals: equals as MetadataScalar | MetadataScalar[] } : { present: true }) },
    ...(v.hide === true ? { hide: true } : {}),
    ...(label ? { label } : {}),
  };
}

/** The conversation categories this deployment declares, in the order its sections are drawn. Read at call time. */
export function conversationCategories(raw: unknown = import.meta.env.VITE_WIDGET_CONVERSATION_CATEGORIES): ConversationCategoryDeclaration[] {
  return jsonList(raw).map(categoryOfEntry).filter((c): c is ConversationCategoryDeclaration => c !== null);
}

function contactKindOfEntry(v: unknown): ContactKindDeclaration | null {
  if (!isRecord(v) || typeof v.id !== 'string' || !ID.test(v.id) || v.id === GENERAL_CONTACT_KIND) return null;
  const required = Array.isArray(v.required) ? v.required : [];
  if (!required.every((f) => (EXTRA_REQUIRED as readonly unknown[]).includes(f))) return null;
  const labels: ContactKindDeclaration['labels'] = {};
  if (isRecord(v.labels)) {
    for (const key of [...CONTACT_FIELDS, 'title' as const]) {
      const text = declaredText(v.labels[key]);
      if (text) labels[key] = text;
    }
  }
  return { id: v.id, required: required as ContactField[], labels };
}

/** The contact-form kinds this deployment declares beside `general`. Read at call time. */
export function contactKinds(raw: unknown = import.meta.env.VITE_WIDGET_CONTACT_KINDS): ContactKindDeclaration[] {
  return jsonList(raw).map(contactKindOfEntry).filter((k): k is ContactKindDeclaration => k !== null);
}

/** A channel a registered number may be reached on, as the visitor may consent to it beside the number. */
export type PhoneConsentRoute = 'sms' | 'call';
export interface PhoneConsentChannel {
  route: PhoneConsentRoute;
  /** The words beside the checkbox, by language: what the visitor agrees to on this channel. */
  text: DeclaredText;
  /** The pages the words point to (terms, privacy), each an https address and its label by language. */
  links: Array<{ href: string; label: DeclaredText }>;
}
/** The deployment's phone consent: its channels, and the version their words are recorded under. */
export interface PhoneConsentDeclaration {
  version: string;
  channels: PhoneConsentChannel[];
}
const CONSENT_ROUTES: readonly PhoneConsentRoute[] = ['sms', 'call'];
const CONSENT_VERSION = /^[a-z0-9][a-z0-9.-]{0,31}$/;

/**
 * THE CHANNELS A VISITOR MAY CONSENT TO BESIDE THEIR NUMBER (`VITE_WIDGET_PHONE_CONSENT`), as the deployment words them: texts,
 * calls, or both, each its own checkbox, unticked and never required. The deployment owns the words and is responsible for
 * their meeting each channel's requirements (carrier registration, consent and opt-out rules). A registration records which
 * channels were ticked and `version`, never the words, so the words a version names are kept with the deployment's config.
 * Absent or malformed, no consent is offered. Read at call time.
 */
export function phoneConsent(raw: unknown = import.meta.env.VITE_WIDGET_PHONE_CONSENT): PhoneConsentDeclaration | null {
  let v: unknown;
  try { v = JSON.parse(String(raw || 'null')); } catch { return null; }
  if (!isRecord(v) || typeof v.version !== 'string' || !CONSENT_VERSION.test(v.version) || !Array.isArray(v.channels)) return null;
  const channels: PhoneConsentChannel[] = [];
  for (const c of v.channels) {
    if (!isRecord(c) || !(CONSENT_ROUTES as readonly unknown[]).includes(c.route) || channels.some((x) => x.route === c.route)) return null;
    const text = declaredText(c.text);
    if (!text) return null;
    const links: PhoneConsentChannel['links'] = [];
    for (const l of Array.isArray(c.links) ? c.links : []) {
      const label = isRecord(l) ? declaredText(l.label) : undefined;
      if (!isRecord(l) || typeof l.href !== 'string' || !/^https:\/\/[^\s]+$/.test(l.href) || !label) return null;
      links.push({ href: l.href, label });
    }
    channels.push({ route: c.route as PhoneConsentRoute, text, links });
  }
  return channels.length ? { version: v.version, channels } : null;
}

/**
 * THE GUEST NOTICE THE DEPLOYMENT WORDS (`widgetGuestNotice`, `VITE_WIDGET_GUEST_NOTICE`): the card a visitor reads before a guest
 * start. Each field it declares replaces the widget's sample in that language (`declaredCopy`); its points and links are drawn
 * in order. Malformed, it is ignored whole, and the sample shows, as with no declaration.
 */
export interface GuestNoticeDeclaration {
  heading?: DeclaredText;
  body?: DeclaredText;
  points: DeclaredText[];
  accept?: DeclaredText;
  links: Array<{ href: string; label: DeclaredText }>;
}

export function guestNotice(raw: unknown = import.meta.env.VITE_WIDGET_GUEST_NOTICE): GuestNoticeDeclaration | null {
  let v: unknown;
  try { v = JSON.parse(String(raw || 'null')); } catch { return null; }
  if (!isRecord(v)) return null;
  const optional = (x: unknown): DeclaredText | undefined | false => (x === undefined ? undefined : declaredText(x) ?? false);
  const heading = optional(v.heading), body = optional(v.body), accept = optional(v.accept);
  if (heading === false || body === false || accept === false) return null;
  const points: DeclaredText[] = [];
  for (const p of Array.isArray(v.points) ? v.points : []) {
    const text = declaredText(p);
    if (!text) return null;
    points.push(text);
  }
  if (!body && !points.length) return null;
  const links: GuestNoticeDeclaration['links'] = [];
  for (const l of Array.isArray(v.links) ? v.links : []) {
    const label = isRecord(l) ? declaredText(l.label) : undefined;
    if (!isRecord(l) || typeof l.href !== 'string' || !/^https:\/\/[^\s]+$/.test(l.href) || !label) return null;
    links.push({ href: l.href, label });
  }
  return { ...(heading && { heading }), ...(body && { body }), points, ...(accept && { accept }), links };
}

/**
 * The declared copy as widget translation keys, by language: a category's label is `widget.list.category.<id>` and a
 * contact kind's labels are `widget.contact.kind.<id>.<field>`, so a component reads them through `t` like any other
 * string, and a language the declaration does not name falls back the way every key does.
 */
export function declaredCopy(
  categories: readonly ConversationCategoryDeclaration[] = conversationCategories(),
  kinds: readonly ContactKindDeclaration[] = contactKinds(),
  consent: PhoneConsentDeclaration | null = phoneConsent(),
  notice: GuestNoticeDeclaration | null = guestNotice(),
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  const put = (text: DeclaredText | undefined, key: string) => {
    for (const [lang, value] of Object.entries(text ?? {})) (out[lang] ??= {})[key] = value;
  };
  for (const c of categories) put(c.label, `widget.list.category.${c.id}`);
  for (const k of kinds) for (const [field, text] of Object.entries(k.labels)) put(text, `widget.contact.kind.${k.id}.${field}`);
  for (const c of consent?.channels ?? []) {
    put(c.text, `widget.contact.consent.${c.route}.text`);
    c.links.forEach((l, i) => put(l.label, `widget.contact.consent.${c.route}.link${i}`));
  }
  // The notice's sample is replaced only where the deployment words a field: an undeclared heading keeps the widget's own.
  if (notice) {
    put(notice.heading, 'widget.notice.heading');
    put(notice.body, 'widget.notice.body');
    put(notice.accept, 'widget.notice.accept');
    notice.points.forEach((text, i) => put(text, `widget.notice.point${i}`));
    notice.links.forEach((l, i) => put(l.label, `widget.notice.link${i}`));
  }
  return out;
}
