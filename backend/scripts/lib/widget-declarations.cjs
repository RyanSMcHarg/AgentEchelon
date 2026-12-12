/**
 * WHAT A DEPLOYMENT DECLARES TO ITS WIDGET: the conversation list's categories (`widgetConversationCategories`) and
 * the contact form's kinds beside `general` (`widgetContactKinds`), both from `deploy.config.json`, written to the
 * widget's `.env` as JSON by `gen-frontend-env.mjs` (`VITE_WIDGET_CONVERSATION_CATEGORIES`, `VITE_WIDGET_CONTACT_KINDS`).
 *
 * Core declares neither: with none, the list is one section of every conversation and the form is the `general` one.
 * A malformed declaration is refused here, before a build bakes it in, with every problem named at once. The widget
 * reads the same shape defensively (`frontend/packages/widget/src/config.ts`), so the two agree on what an entry is.
 *
 * The phone consent (`widgetPhoneConsent`, `VITE_WIDGET_PHONE_CONSENT`): `{ version, channels: [{ route, text, links }] }`, one
 * checkbox per channel (`sms`, `call`) beside the number, worded by the deployment, which is responsible for the words meeting
 * each channel's requirements. A registration records the channels ticked and `version`, so new words take a new version.
 *
 * The guest notice (`widgetGuestNotice`, `VITE_WIDGET_GUEST_NOTICE`): `{ heading, body, points, accept, links }`, the card a visitor
 * reads before a guest start, worded by the deployment. The guest issuer's `noticeVersion` is what a start records as shown,
 * so new words take a new `noticeVersion`. With none declared, the widget shows its own sample notice.
 *
 * The visitor's sign-in (`widgetGuestSignIn`, default true): `false` where the host page already offers sign-in, so the widget
 * offers a visitor no Sign in of its own (upgrade path `bind`, dropped from `VITE_GUEST_UPGRADE_PATHS`). The path itself is
 * unchanged: a visitor who signs in at the host still continues their visit.
 *
 * The visitor's registration (`widgetGuestRegistration`, default true): `false` where the host page already offers a way to
 * request an account or sign up, so the widget shows no "Leave your details" form of its own (upgrade path `claim`, dropped from
 * `VITE_GUEST_UPGRADE_PATHS`). The guest conversation type still declares the path; only the widget's own form is withdrawn.
 *
 * Copy is declared by language tag, the shape an issuer's `displayName` takes (`{ "en": "Support" }`), and the widget
 * adds it to its own translations, so a declared label falls back like every other string.
 *
 * A category's match reads channel Metadata, which members can write, so a category decides where a conversation is
 * drawn and nothing about who may open it.
 */

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const DEFAULT_CATEGORY = 'conversations';
const GENERAL_CONTACT_KIND = 'general';
const CONTACT_FIELDS = ['name', 'role', 'email', 'company', 'note'];
const EXTRA_REQUIRED = ['role', 'company', 'note'];

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isScalar = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function textErrors(where, v) {
  if (!isRecord(v) || !Object.keys(v).length) return [`${where} is copy by language tag, e.g. { "en": "Support" }`];
  return Object.entries(v)
    .filter(([lang, text]) => !LANG.test(lang) || typeof text !== 'string' || !text.trim())
    .map(([lang]) => `${where}.${lang} is not a language tag with non-empty text`);
}

function categoryErrors(list) {
  if (!Array.isArray(list)) return ['widgetConversationCategories is a list'];
  const errors = [];
  let defaults = 0;
  list.forEach((c, i) => {
    const at = `widgetConversationCategories[${i}]`;
    if (!isRecord(c)) return errors.push(`${at} is an object`);
    const unknown = Object.keys(c).filter((k) => !['id', 'match', 'hide', 'label'].includes(k));
    if (unknown.length) errors.push(`${at} has fields it does not declare: ${unknown.join(', ')}`);
    if (typeof c.id !== 'string' || !ID.test(c.id)) errors.push(`${at}.id is [a-z][a-z0-9-]*, at most 32 characters`);
    if (c.label !== undefined) errors.push(...textErrors(`${at}.label`, c.label));
    if (c.hide !== undefined && typeof c.hide !== 'boolean') errors.push(`${at}.hide is true or false`);
    if (c.match === undefined) {
      if (c.id !== DEFAULT_CATEGORY) errors.push(`${at} has no match: only "${DEFAULT_CATEGORY}", the default section, is declared without one`);
      else if (c.hide) errors.push(`${at}: the default section is never hidden`);
      defaults += 1;
      return undefined;
    }
    if (c.id === DEFAULT_CATEGORY) errors.push(`${at}: "${DEFAULT_CATEGORY}" is the default section and takes no match`);
    const m = c.match;
    if (!isRecord(m)) return errors.push(`${at}.match is { field, equals } or { field, present: true }`);
    if (typeof m.field !== 'string' || !FIELD.test(m.field)) errors.push(`${at}.match.field is a Metadata field name`);
    const hasEquals = m.equals !== undefined;
    if (hasEquals === (m.present === true)) errors.push(`${at}.match takes exactly one of equals or present: true`);
    if (hasEquals && !(isScalar(m.equals) || (Array.isArray(m.equals) && m.equals.length && m.equals.every(isScalar)))) {
      errors.push(`${at}.match.equals is a string, number or boolean, or a non-empty list of them`);
    }
    if (!c.hide && c.label === undefined) errors.push(`${at} is drawn, so it declares a label`);
    return undefined;
  });
  if (defaults > 1) errors.push(`widgetConversationCategories declares "${DEFAULT_CATEGORY}" more than once`);
  return errors;
}

function contactKindErrors(list) {
  if (!Array.isArray(list)) return ['widgetContactKinds is a list'];
  const errors = [];
  const seen = new Set();
  list.forEach((k, i) => {
    const at = `widgetContactKinds[${i}]`;
    if (!isRecord(k)) return errors.push(`${at} is an object`);
    const unknown = Object.keys(k).filter((f) => !['id', 'required', 'labels'].includes(f));
    if (unknown.length) errors.push(`${at} has fields it does not declare: ${unknown.join(', ')}`);
    if (typeof k.id !== 'string' || !ID.test(k.id)) errors.push(`${at}.id is [a-z][a-z0-9-]*, at most 32 characters`);
    else if (k.id === GENERAL_CONTACT_KIND) errors.push(`${at}: "${GENERAL_CONTACT_KIND}" is the form every deployment has, and is not declared`);
    else if (seen.has(k.id)) errors.push(`${at}.id "${k.id}" is declared twice`);
    seen.add(k.id);
    if (k.required !== undefined && !(Array.isArray(k.required) && k.required.every((f) => EXTRA_REQUIRED.includes(f)))) {
      errors.push(`${at}.required lists fields among ${EXTRA_REQUIRED.join(', ')} (name and email are always required)`);
    }
    if (k.labels !== undefined) {
      if (!isRecord(k.labels)) errors.push(`${at}.labels maps a field or "title" to copy by language tag`);
      else {
        for (const [key, text] of Object.entries(k.labels)) {
          if (![...CONTACT_FIELDS, 'title'].includes(key)) errors.push(`${at}.labels.${key} is not a field of the form`);
          else errors.push(...textErrors(`${at}.labels.${key}`, text));
        }
      }
    }
    return undefined;
  });
  return errors;
}

const CONSENT_VERSION = /^[a-z0-9][a-z0-9.-]{0,31}$/;
function phoneConsentErrors(v) {
  if (v === null) return [];
  const at = 'widgetPhoneConsent';
  if (!isRecord(v)) return [`${at} is { version, channels }`];
  const errors = [];
  const unknown = Object.keys(v).filter((k) => !['version', 'channels'].includes(k));
  if (unknown.length) errors.push(`${at} has fields it does not declare: ${unknown.join(', ')}`);
  if (typeof v.version !== 'string' || !CONSENT_VERSION.test(v.version)) errors.push(`${at}.version is [a-z0-9][a-z0-9.-]*, at most 32 characters; new words take a new version`);
  if (!Array.isArray(v.channels) || !v.channels.length) return [...errors, `${at}.channels is a non-empty list`];
  const seen = new Set();
  v.channels.forEach((c, i) => {
    const where = `${at}.channels[${i}]`;
    if (!isRecord(c)) return errors.push(`${where} is an object`);
    const extra = Object.keys(c).filter((k) => !['route', 'text', 'links'].includes(k));
    if (extra.length) errors.push(`${where} has fields it does not declare: ${extra.join(', ')}`);
    if (!['sms', 'call'].includes(c.route)) errors.push(`${where}.route is sms or call, the channels a number is reached on`);
    else if (seen.has(c.route)) errors.push(`${where}.route "${c.route}" is declared twice`);
    seen.add(c.route);
    errors.push(...textErrors(`${where}.text`, c.text));
    if (c.links !== undefined) {
      if (!Array.isArray(c.links)) errors.push(`${where}.links is a list of { href, label }`);
      else c.links.forEach((l, j) => {
        if (!isRecord(l) || typeof l.href !== 'string' || !/^https:\/\/[^\s]+$/.test(l.href)) errors.push(`${where}.links[${j}].href is an https address`);
        else errors.push(...textErrors(`${where}.links[${j}].label`, l.label));
      });
    }
    return undefined;
  });
  return errors;
}

const NOTICE_FIELDS = ['heading', 'body', 'points', 'accept', 'links'];
function guestNoticeErrors(v) {
  if (v === null) return [];
  const at = 'widgetGuestNotice';
  if (!isRecord(v)) return [`${at} is { heading, body, points, accept, links }`];
  const errors = [];
  const unknown = Object.keys(v).filter((k) => !NOTICE_FIELDS.includes(k));
  if (unknown.length) errors.push(`${at} has fields it does not declare: ${unknown.join(', ')}`);
  for (const k of ['heading', 'body', 'accept']) if (v[k] !== undefined) errors.push(...textErrors(`${at}.${k}`, v[k]));
  if (v.points !== undefined) {
    if (!Array.isArray(v.points) || !v.points.length) errors.push(`${at}.points is a non-empty list of copy by language tag`);
    else v.points.forEach((p, i) => errors.push(...textErrors(`${at}.points[${i}]`, p)));
  }
  if (v.body === undefined && v.points === undefined) errors.push(`${at} declares a body, points, or both: a notice says something`);
  if (v.links !== undefined) {
    if (!Array.isArray(v.links)) errors.push(`${at}.links is a list of { href, label }`);
    else v.links.forEach((l, j) => {
      if (!isRecord(l) || typeof l.href !== 'string' || !/^https:\/\/[^\s]+$/.test(l.href)) errors.push(`${at}.links[${j}].href is an https address`);
      else errors.push(...textErrors(`${at}.links[${j}].label`, l.label));
    });
  }
  return errors;
}

/**
 * The two declarations from a deploy config, checked. Throws naming every problem; returns `{ categories, contactKinds, phoneConsent, guestNotice }`,
 * each `[]` when the deployment declares none.
 */
function widgetDeclarations(config) {
  const categories = config.widgetConversationCategories === undefined || config.widgetConversationCategories === '' ? [] : config.widgetConversationCategories;
  const contactKinds = config.widgetContactKinds === undefined || config.widgetContactKinds === '' ? [] : config.widgetContactKinds;
  const phoneConsent = config.widgetPhoneConsent === undefined || config.widgetPhoneConsent === '' ? null : config.widgetPhoneConsent;
  const guestNotice = config.widgetGuestNotice === undefined || config.widgetGuestNotice === '' ? null : config.widgetGuestNotice;
  const guestSignIn = config.widgetGuestSignIn === undefined ? true : config.widgetGuestSignIn;
  const guestRegistration = config.widgetGuestRegistration === undefined ? true : config.widgetGuestRegistration;
  const errors = [...categoryErrors(categories), ...contactKindErrors(contactKinds), ...phoneConsentErrors(phoneConsent), ...guestNoticeErrors(guestNotice),
    ...(typeof guestSignIn === 'boolean' ? [] : ['widgetGuestSignIn is true or false']),
    ...(typeof guestRegistration === 'boolean' ? [] : ['widgetGuestRegistration is true or false'])];
  if (errors.length) throw new Error(`deploy.config.json declares the widget wrongly:\n  - ${errors.join('\n  - ')}`);
  return { categories, contactKinds, phoneConsent, guestNotice, guestSignIn, guestRegistration };
}

/**
 * One declaration as a widget `.env` line, quoted the way `VITE_ISSUERS` is (`viteIssuersLine`): single-quoted JSON
 * with `'` and `$` escaped, so dotenv neither ends the value early nor expands it. Commented out when none is declared.
 */
function widgetDeclarationLine(name, list) {
  if (!list || (Array.isArray(list) && !list.length)) return `# ${name} - not declared`;
  // EACH ' AND $ BECOMES ITS JSON UNICODE ESCAPE (backslash, u, four hex digits), which JSON.parse reads back as itself.
  const json = JSON.stringify(list).replace(/['$]/g, (c) => String.fromCharCode(92) + 'u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return `${name}='${json}'`;
}

module.exports = { widgetDeclarations, widgetDeclarationLine, DEFAULT_CATEGORY, GENERAL_CONTACT_KIND };
