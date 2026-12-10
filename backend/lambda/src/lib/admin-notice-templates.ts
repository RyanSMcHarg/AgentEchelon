/**
 * THE OPERATOR NOTICES ARE MESSAGE TEMPLATES, SAID BY THE ADMIN ASSISTANT (ADR-062 decision 6).
 *
 * A notice posted into the admin notification channel (a turn that did not start, an assistant error, a membership audit
 * finding, an unrevoked connector grant, a guest outage, an alarm, a de-identified copy run) is a `kind: message`
 * template with a `chat` line and an `email.subject`, shipped here in English word for word as the code said it before.
 *
 * WHO OWNS THE WORDS. The admin assistant is the admin plane's assistant, and the admin plane is a classification of its own
 * (`admin`, `adminPlane: true`, `lib/config/profiles.ts`), so its family sits where every assistant's does, under its
 * classification: `templates/admin/_assistants/admin-agent/<name>/`, written by the operator's script
 * (`npm run template -- put admin <file> --assistant admin-agent --activate`). Selection is the admin assistant's own, then
 * the shipped one (`adminNoticeTemplate`), read by the one function that posts into the channel (`admin-alert-poster.ts`),
 * whose role reads that family and no other (`admin-services-stack.ts`).
 *
 * A SERVICE NAMES A NOTICE AND PASSES VALUES, NEVER TEXT. The emitter names the template, its values, and for a field
 * whose words depend on a case (an alarm or a recovery, which way a revoke went) the LABEL that fills it
 * (`label.<name>`, a section of the template), so a rewording of the labels reaches the notice too. The emitter also
 * renders the shipped template as the notice's `content` and `subject`: the CloudWatch line, the alarm's own email and a
 * deployment without the admin capability read those, and the poster falls back to them when the admin assistant's family
 * cannot be read.
 *
 * PURE apart from `adminNoticeTemplate`, whose store read is injected.
 */
import { parseTemplate, type ParsedTemplate } from './document-template.js';
import { renderMessageTemplate } from './message-template.js';
import { shippedMessageSource, type ShippedMessageEntry } from './shipped-message-templates.js';

/** The admin plane's classification and its assistant, whose family the operator notices are said from. */
export const ADMIN_NOTICE_CLASSIFICATION = 'admin';
export const ADMIN_NOTICE_ASSISTANT = 'admin-agent';

const text = 'value:text';
const long = 'value:longText';
const id = 'value:id';

const notice = (name: string, description: string, fields: Record<string, string>, sections: Record<string, string>): ShippedMessageEntry => ({
  name, kind: 'message', description, fields,
  sections: Object.fromEntries(Object.entries(sections).map(([s, t]) => [s, { text: t }])),
});

/** Every operator notice the platform ships, by name, word for word what its emitter composed before. */
const ENTRIES: readonly ShippedMessageEntry[] = [
  notice('turn-not-started', 'Tells the operators a turn could not start', { why: text, classification: id, assistant: long, conversation: long }, {
    chat: 'A turn could not start: {{why}}.\nClassification: {{classification}}\nAssistant: {{assistant}}\nConversation: {{conversation}}',
    'email.subject': '[Assistant] A turn could not start in a {{classification}} conversation',
    'label.unknown': 'unknown',
    'label.notResolved': 'not resolved',
    'label.none': 'none',
  }),
  notice('assistant-error', 'Tells the operators an assistant\'s turn failed', { classification: id, error: text, detail: long, task: text, channel: long, time: text }, {
    chat: '**Assistant error** ({{classification}} tier)\n\n**Error:** {{error}}\n**Detail:** {{detail}}\n**Task:** {{task}}\n**Channel:** {{channel}}\n**Time:** {{time}}',
    'email.subject': 'Assistant error: {{error}} ({{classification}} tier)',
  }),
  notice('uncleared-membership', 'Tells the operators the membership audit found a member or an assistant a conversation\'s classification does not admit', {
    clearance: id, noun: text, verb: text, classification: id, channel: long, heading: text, member: long, tail: long,
  }, {
    chat: 'Security audit: a {{clearance}}-tier {{noun}} {{verb}} a {{classification}}-tier conversation.\nChannel: {{channel}}\n{{heading}}: {{member}}\n{{tail}}',
    'email.subject': '[Security] Uncleared {{noun}} on a {{classification}} conversation',
    'label.member': 'member',
    'label.assistant': 'assistant',
    'label.memberHeading': 'Member',
    'label.assistantHeading': 'Assistant',
    'label.removed': 'was removed from',
    'label.found': 'was found on',
    'label.stillOn': 'is still on',
    'label.revoked': 'The membership has been revoked.',
    'label.alreadyGone': 'The membership was already gone when the audit tried to revoke it.',
    'label.failed': 'The audit could not revoke the membership. It is still in place; remove it by hand and check the audit role.',
    'label.reported': 'Enforcement is off; the membership was left in place. Flip the enforce toggle in the admin dashboard (or set MEMBERSHIP_AUDIT_ENFORCE) to auto-revoke.',
  }),
  notice('recorded-clearance-mismatch', 'Tells the operators a member\'s last recorded sign-in does not reach a conversation they are on', {
    recorded: id, classification: id, channel: long, member: long, issuer: long, recordedAt: text,
  }, {
    chat: 'Security audit: a member whose last recorded sign-in was cleared for {{recorded}} is on a {{classification}}-tier conversation.\n'
      + 'Channel: {{channel}}\nMember: {{member}}\nIssuer: {{issuer}}, recorded {{recordedAt}}\n'
      + 'This is read from the record of their last sign-in, not their current clearance, so the membership was left in place.',
    'email.subject': '[Security] A recorded clearance does not reach a {{classification}} conversation',
  }),
  notice('connector-grant-unrevoked', 'Tells the operators a connector grant could not be revoked at the vendor', { connector: id, person: id }, {
    chat: 'A per-person grant for the **{{connector}}** connector failed revocation at the vendor on every retry and has been deleted here. Revoke it at the vendor by hand for person `{{person}}`.',
    'email.subject': 'A {{connector}} grant could not be revoked at the vendor',
  }),
  notice('surface-original-remains', 'Tells the operators a message deleted or redacted here still stands on the client surface it came from', { connector: id, conversation: id }, {
    chat: 'A message deleted or redacted in conversation `{{conversation}}` came from the **{{connector}}** connector\'s surface, where its original still stands: only that workspace\'s administrators can remove it there.',
    'email.subject': 'A removed message still stands on {{connector}}',
  }),
  // A MEMBER THE PLATFORM CANNOT NAME: a surface user in a bound channel who is no linked member of its conversation (`chat`), or a
  // conversation member with no identity on the surface (`chat.member`). Ids alone, never a name or a message's words.
  notice('surface-member-unidentified', 'Tells the operators a client surface channel held someone the platform cannot name, and what was done', {
    connector: id, channel: id, account: id, action: id,
  }, {
    chat: 'Security: the **{{connector}}** channel `{{channel}}` held the account `{{account}}`, which is not the linked account of any member of its conversation. Action taken: `{{action}}` (`removed`: the account was removed from the channel; `removal-refused`: the surface refused the removal, so remove the account by hand and check the app\'s scopes).',
    'chat.member': 'Security: member `{{account}}` of the conversation bound to the **{{connector}}** channel `{{channel}}` was addressed there and has no linked account on that surface, so the address was said as a name. Action taken: `{{action}}`.',
    'email.subject': '[Security] {{connector}} channel {{channel}} held an account the platform cannot name',
  }),
  // EACH CONFLICT NAMES ITS OWN REMEDY: the provider's assignment wins over another person's link by an override (`chat`); a person's own
  // link of another account is removed by unlinking that person at the issuer's provisioned connectors (`chat.personHasAnother`), never
  // by an override, which only moves an account another person holds.
  notice('idp-link-conflict', 'Tells the operators an identity provider assigns a vendor account that conflicts with an existing link, and nothing was changed', {
    issuer: id, connector: id, account: text, reason: id, person: id,
  }, {
    chat: 'The identity provider **{{issuer}}** assigns the **{{connector}}** account `{{account}}` to a person, and that account is already linked to someone else (`{{reason}}`). Nothing was changed. To let the identity provider\'s assignment win, run `npm run idp-links -- reconcile --issuer {{issuer}} --prefer-idp {{connector}}:{{account}}`; otherwise correct the assignment at the identity provider.',
    'chat.personHasAnother': 'The identity provider **{{issuer}}** assigns the **{{connector}}** account `{{account}}` to person `{{person}}`, who already linked another **{{connector}}** account themselves (`{{reason}}`). Nothing was changed. If the assignment is right, ask the person to unlink their other account from their account settings, or unlink them at the issuer\'s provisioned connectors with `npm run idp-links -- unlink --issuer {{issuer}} --person {{person}}`, then run `npm run idp-links -- reconcile --issuer {{issuer}}`; otherwise correct the assignment at the identity provider.',
    'email.subject': '[Security] An identity provider assignment conflicts with a {{connector}} link',
  }),
  notice('idp-answer-unclear', 'Tells the operators an identity provider gave an answer that does not say whether an account is still assigned, and nothing was changed', {
    issuer: id, connector: id, reason: id, person: id,
  }, {
    'chat.person': 'The identity provider **{{issuer}}** did not say clearly whether person `{{person}}` still holds their **{{connector}}** account (`{{reason}}`: `user-not-found`, their user is not visible to its API client and could not be confirmed deleted; `app-not-found`, the declared app is not visible to its API client; `app-inactive`, the app is deactivated; `forbidden`, the API client lacks a scope or a role). Their link was kept. If the person was removed at the identity provider, unlink them: `npm run idp-links -- unlink --issuer {{issuer}} --person {{person}}`. Otherwise correct the declaration or the API client\'s access, then run `npm run idp-links -- reconcile --issuer {{issuer}}`.',
    chat: 'The identity provider **{{issuer}}** did not say clearly whether a **{{connector}}** account is still assigned (`{{reason}}`: `app-not-found`, the declared app is not visible to its API client, so check the connector\'s `provisionedBy.app` and that the app exists; `app-inactive`, the app is deactivated; `user-not-found`, the user is not visible to its API client, so check that the API client\'s admin role covers the user; `forbidden`, the API client lacks a scope or a role). Nothing was linked or unlinked. Correct the declaration or the API client\'s access, then run `npm run idp-links -- reconcile --issuer {{issuer}}`.',
    'email.subject': '[Security] {{issuer}} did not say whether a {{connector}} account is assigned',
  }),
  notice('telephony-call-limit', 'Tells the operators a call was refused because the deployment reached a spend limit on calls', { connector: id, limit: id }, {
    chat: 'A call on the **{{connector}}** connector was refused: its **{{limit}}** limit is reached (`breaker-open`: the call breaker is open; `minutes`: this hour\'s call minutes are used; `concurrent`: the most calls at once are in progress; `unreadable`: a limit could not be read). New calls are refused until it clears. Said once an hour per limit.',
    'email.subject': 'Calls are refused on {{connector}}: a spend limit is reached',
  }),
  notice('required-fan-out-undeclared', 'Tells the operators an assistant version runs a workflow step that requires a fan-out the version declares no delegation for, so that step holds every task', {
    assistant: id, version: text, workflow: id, step: id, classification: id,
  }, {
    chat: '**{{assistant}}** ({{classification}}) version {{version}} cannot finish the **{{step}}** step of the **{{workflow}}** workflow. The step requires a fan-out (`delegate_subtasks`), and this version declares no `delegation` for `{{workflow}}`, so every task in that step stays there and its answer says it is not done. Import or activate a version of {{assistant}} that declares `delegation` for `{{workflow}}`. Said once per version.',
    'email.subject': '{{assistant}} version {{version}} holds the {{workflow}} workflow at {{step}}: no delegation declared',
  }),
  notice('guest-unavailable', 'Tells the operators guest sessions are refused because a control could not answer', { flow: id, detail: long }, {
    chat: 'Guest {{flow}} refused a visitor because something it decides on could not be read: {{detail}}. Every guest control fails closed, so visitors are refused until it answers again.',
    'email.subject': 'Guest sessions are refused: a control could not answer',
  }),
  // A REGISTRATION HELD FOR AN ADMINISTRATOR (DESIGN-EVENT-TARGETS 13.11): identifiers and a time, never what the visitor typed.
  // `console` is the run's own link to the registration in the console's Registrations view, or the view's name where the
  // deployment declares no console origin.
  notice('registration-awaiting-approval', 'Tells the operators a registration waits for an administrator\'s approval', {
    registrationId: id, issuer: id, into: id, expiresAt: text, console: long,
  }, {
    chat: 'A registration through **{{issuer}}** waits for an administrator\'s approval. Approving it emails the visitor a sign-in link that opens a **{{into}}** conversation.\n'
      + '**Registration:** `{{registrationId}}`\n**Lapses:** {{expiresAt}}\n**Review it:** {{console}}',
    'email.subject': 'A registration waits for approval',
  }),
  // THE HOUR'S LIMIT REACHED: one notice in place of every registration notice past it, pointing at the view that lists them all.
  notice('registration-notices-coalesced', 'Tells the operators more registrations are waiting this hour than are posted one by one', {
    limit: text, console: long,
  }, {
    chat: 'More than {{limit}} registrations entered the wait this hour. The rest are not posted one by one; every waiting registration is listed in the console: {{console}}',
    'email.subject': 'More registrations are waiting than are posted one by one',
  }),
  // A MEETING REQUEST WAITING FOR ITS OWNER (DESIGN-MEETING-REQUESTS 2): when and how long, and the console link where it is read and
  // answered. The purpose, in the customer's words, is read in the console, never posted here.
  notice('meeting-requested', 'Tells the owner a customer asks for a meeting', {
    requestId: id, start: text, length: text, console: long,
  }, {
    chat: 'A customer asks for a **{{length}}-minute** meeting at **{{start}}**.\n**Request:** `{{requestId}}`\n**Accept or decline it:** {{console}}',
    'email.subject': 'A meeting request waits for your answer',
  }),
  // AN ACCEPTED MEETING IS ABOUT TO START (DESIGN-MEETING-REQUESTS 4): the owner's reminder, beside the customer's in their conversation.
  notice('meeting-reminder', 'Reminds the owner an accepted meeting starts soon', {
    requestId: id, start: text, length: text, minutes: text, console: long,
  }, {
    chat: 'Your **{{length}}-minute** meeting at **{{start}}** starts in {{minutes}} minutes. It opens in the customer\'s conversation.\n**Request:** `{{requestId}}`\n**Open it:** {{console}}',
    'email.subject': 'Your meeting at {{start}} starts in {{minutes}} minutes',
  }),
  // THE CUSTOMER NEVER JOINED (DESIGN-MEETING-REQUESTS 4): reported once, a few minutes after the start, from the meeting's own record.
  notice('meeting-no-show', 'Tells the owner the customer did not join an accepted meeting', {
    requestId: id, start: text, console: long,
  }, {
    chat: 'The customer did not join the meeting at **{{start}}**.\n**Request:** `{{requestId}}`\n**Open it:** {{console}}',
    'email.subject': 'The customer did not join the meeting at {{start}}',
  }),
  // THE CUSTOMER WITHDREW OR CANCELLED (DESIGN-MEETING-REQUESTS 4): when, and the console link; never their words.
  notice('meeting-withdrawn-by-customer', 'Tells the owner a customer withdrew a meeting request', {
    requestId: id, start: text, console: long,
  }, {
    chat: 'The customer withdrew the meeting request for **{{start}}**.\n**Request:** `{{requestId}}`\n**Open it:** {{console}}',
    'email.subject': 'A meeting request for {{start}} was withdrawn',
  }),
  notice('meeting-cancelled-by-customer', 'Tells the owner a customer cancelled an accepted meeting', {
    requestId: id, start: text, console: long,
  }, {
    chat: 'The customer cancelled the meeting at **{{start}}**.\n**Request:** `{{requestId}}`\n**Open it:** {{console}}',
    'email.subject': 'The meeting at {{start}} was cancelled',
  }),
  notice('activated-past-golden-gate','Tells the operators an administrator activated an assistant version past the golden gate', {
    assistant: id, version: text, refusal: id, actor: long, reason: long,
  }, {
    chat: '**{{assistant}}** version {{version}} was activated past the golden gate, which refused it with `{{refusal}}`.\n**By:** {{actor}}\n**Reason:** {{reason}}',
    'email.subject': '{{assistant}} was activated past the golden gate',
  }),
  notice('cloudwatch-alarm', 'Tells the operators an alarm changed state', { state: text, name: long, description: long, reason: long, when: text, dashboard: long }, {
    chat: '**{{state}}:** {{name}}\n**What:** {{description}}\n**CloudWatch:** {{reason}}\n**When:** {{when}}\n**Dashboard:** {{dashboard}}',
    'email.subject': '{{state}}: {{name}}',
    'label.alarm': 'Alarm',
    'label.recovered': 'Recovered',
    'label.anAlarm': 'an alarm',
    'label.noReason': '(no reason given)',
  }),
  notice('clean-copy-run', 'Tells the operators how a de-identified copy run ended', {
    outcome: text, conversations: text, took: text, remaining: text, failure: long,
  }, {
    chat: 'De-identified copy: run {{outcome}}. {{conversations}} conversation(s) brought up to date in {{took}}; nothing is pending.',
    'chat.incomplete': 'De-identified copy: run {{outcome}}. {{conversations}} conversation(s) brought up to date in {{took}}; '
      + '{{remaining}} still pending, picked up by the next run. For anything urgent, read the conversation in the archive.',
    'chat.failed': 'De-identified copy: run {{outcome}}. {{failure}} {{conversations}} conversation(s) were written first; '
      + 'the rest stay pending and the next run resumes them. For anything urgent, read the conversation in the archive.',
    'email.subject': 'De-identified copy: run {{outcome}}',
    'label.complete': 'complete',
    'label.incomplete': 'INCOMPLETE',
    'label.failed': 'FAILED',
    'label.some': 'some',
    'label.unknownFailure': 'Unknown failure.',
  }),
];

let catalog: Map<string, { entry: ShippedMessageEntry; source: string; template: ParsedTemplate }> | undefined;

/** Every operator notice template the platform ships, parsed once. */
export function shippedAdminNotices(): Map<string, { entry: ShippedMessageEntry; source: string; template: ParsedTemplate }> {
  if (catalog) return catalog;
  const out = new Map<string, { entry: ShippedMessageEntry; source: string; template: ParsedTemplate }>();
  for (const entry of ENTRIES) {
    const source = shippedMessageSource(entry);
    out.set(entry.name, { entry, source, template: parseTemplate(source) });
  }
  catalog = out;
  return out;
}

/** One shipped operator notice template. Throws for a name the platform does not ship. */
export function shippedAdminNotice(name: string): ParsedTemplate {
  const t = shippedAdminNotices().get(name);
  if (!t) throw new Error(`the platform ships no operator notice "${name}"`);
  return t.template;
}

/** What an emitter names: the template, its values, the labels that fill a field by case, and the chat form. */
export interface AdminNoticeWords {
  name: string;
  values: Record<string, string | number>;
  /** Field to the `label.<name>` section that fills it. */
  labels?: Record<string, string>;
  /** The `chat.<form>` line, where the template has one per case. */
  form?: string;
}

/**
 * THE NOTICE, RENDERED from a template: each label filled from the template's own label section, then every value
 * checked, capped and stripped by its declared type, and a line naming a field with no value left out. Undefined when
 * the template cannot say it (a label it does not declare, or no line), so the caller falls back to what it has.
 */
export function renderAdminNotice(template: ParsedTemplate, words: AdminNoticeWords): { content: string; subject: string } | undefined {
  const sections = template.messageSections ?? {};
  const values: Record<string, unknown> = { ...words.values };
  for (const [field, label] of Object.entries(words.labels ?? {})) {
    const said = sections[`label.${label}`];
    if (said === undefined) return undefined;
    values[field] = said;
  }
  const chat = words.form ? `chat.${words.form}` : 'chat';
  const rendered = renderMessageTemplate(template, values, { sections: [chat, 'email.subject'], refusedValue: 'empty' });
  if (!rendered.ok) return undefined;
  const content = (rendered.sections[chat] ?? '').trim();
  const subject = (rendered.sections['email.subject'] ?? '').trim();
  return content && subject ? { content, subject } : undefined;
}

/** The notice as the shipped template says it: what an emitter logs and carries, and the poster's fallback. */
export function shippedAdminNoticeText(words: AdminNoticeWords): { content: string; subject: string } {
  const out = renderAdminNotice(shippedAdminNotice(words.name), words);
  if (!out) throw new Error(`the operator notice "${words.name}" could not be said from its shipped template`);
  return out;
}

/** Reads one template from the admin assistant's family, or undefined when it holds none of that name. */
export type AdminFamilyReader = (name: string) => Promise<ParsedTemplate | undefined>;

/**
 * THE TEMPLATE A NOTICE IS SAID FROM: the admin assistant's own, then the shipped one. A template of the admin assistant's that
 * is not a message, or that declares a field the shipped one does not, is passed over, so a rewording can neither drop
 * the notice nor ask for a value the emitter does not supply. A read that fails is the shipped template.
 */
export async function adminNoticeTemplate(name: string, readOwn: AdminFamilyReader): Promise<{ template: ParsedTemplate; origin: 'assistant' | 'shipped' }> {
  const shipped = shippedAdminNotice(name);
  const own = await readOwn(name).catch((err) => {
    console.warn('[admin-notice] the admin assistant\'s template could not be read; the shipped one is said', { template: name, err: (err as Error)?.name });
    return undefined;
  });
  if (own && own.kind === 'message' && Object.entries(own.fields ?? {}).every(([f, b]) => shipped.fields?.[f] === b)) {
    return { template: own, origin: 'assistant' };
  }
  return { template: shipped, origin: 'shipped' };
}
