/**
 * THE PLATFORM'S NOTICE TYPES (DESIGN-EVENT-TARGETS section 12): every `ae.alert` a component raises, by the `messageType` it
 * carries as its `detail-type`, the templates the admin assistant words it from, and whether it is a security notice.
 *
 * AdminServices owns one rule per entry, each posting into the admin notifications conversation. A security notice's rule is
 * always enabled: the trigger service holds no grant on it and refuses a request naming it. An operational notice's rule is
 * switched on or off by an administrator through the trigger service, and the switch survives a deploy because the rule's
 * state is read from a parameter no stack owns (`adminNoticeStateParam`).
 *
 * A raiser's `messageType` and template are checked against this catalog by `every-admin-notice-type-is-catalogued.test.ts`,
 * so a notice never goes unrouted.
 */

/** The boundary refusal alarm's name ends with this (`AssistantRefusedByClassificationAlarm`, the Archive stack, ADR-045). */
export const BOUNDARY_REFUSAL_ALARM_SUFFIX = '-assistant-refused-by-classification';

/** The source every platform notice carries (`postAdminNotice`), and no member's event may. */
export const ADMIN_NOTICE_SOURCE = 'ae.alert';

/**
 * WHETHER A SOURCE IS A PLATFORM NOTICE'S, OR COULD MATCH ONE (DESIGN-EVENT-TARGETS 13.3): compared without case or surrounding space,
 * so no spelling of it reaches a member path.
 */
export const isAdminNoticeSource = (source: unknown): boolean => typeof source === 'string' && source.trim().toLowerCase() === ADMIN_NOTICE_SOURCE;

/**
 * WHETHER A RULE'S PATTERN COULD MATCH A PLATFORM NOTICE (DESIGN-EVENT-TARGETS 13.3): a pattern with no source, a source that is
 * not a plain list of exact names (a prefix, an anything-but, a wildcard), or any spelling of the notice source could, and no member
 * rule is written with one, however the pattern was chosen.
 */
export function patternCouldMatchAdminNotice(pattern: { source?: unknown }): boolean {
  const source = pattern?.source;
  if (!Array.isArray(source) || source.length === 0) return true;
  return source.some((s) => typeof s !== 'string' || isAdminNoticeSource(s));
}

/** The `messageType` every CloudWatch alarm's notice carries (`alarm-to-admin-channel.ts`). */
export const ALARM_MESSAGE_TYPE = 'cloudwatch_alarm';

export interface AdminNoticeType {
  /** The entry's own key: its rule's construct id, its state parameter and the form's row. */
  key: string;
  /** The `detail-type` the raiser's `ae.alert` carries. */
  messageType: string;
  /** The admin assistant's templates (`admin-notice-templates.ts`) the notice is worded from. */
  templates: readonly string[];
  /** Always on: the trigger service can neither switch nor change its rule. */
  security: boolean;
  /** For an alarm notice, which alarms the rule takes, by the alarm's name in `detail.notice.extra.alarmName`. */
  alarms?: 'boundary-refusal' | 'every-other';
  /**
   * Raised because a visitor acted, not because the platform derived something (13.4). Only its one writer may put it (a bus
   * statement per type), and the run renders it from its checked typed fields alone, never from the event's `subject` or `content`.
   */
  visitorRaised?: boolean;
}

export const ADMIN_NOTICE_TYPES: readonly AdminNoticeType[] = [
  { key: 'membership-audit', messageType: 'membership_audit_finding', templates: ['uncleared-membership', 'recorded-clearance-mismatch'], security: true },
  { key: 'activated-past-golden-gate', messageType: 'activated-past-golden-gate', templates: ['activated-past-golden-gate'], security: true },
  { key: 'boundary-refusal-alarm', messageType: ALARM_MESSAGE_TYPE, templates: ['cloudwatch-alarm'], security: true, alarms: 'boundary-refusal' },
  { key: 'alarm', messageType: ALARM_MESSAGE_TYPE, templates: ['cloudwatch-alarm'], security: false, alarms: 'every-other' },
  { key: 'assistant-error', messageType: 'assistant_error', templates: ['assistant-error'], security: false },
  { key: 'turn-not-started', messageType: 'turn_not_started', templates: ['turn-not-started'], security: false },
  { key: 'connector-grant-unrevoked', messageType: 'connector_grant_unrevoked', templates: ['connector-grant-unrevoked'], security: false },
  { key: 'guest-unavailable', messageType: 'guest-unavailable', templates: ['guest-unavailable'], security: false },
  { key: 'surface-original-remains', messageType: 'surface-original-remains', templates: ['surface-original-remains'], security: true },
  { key: 'surface-member-unidentified', messageType: 'surface-member-unidentified', templates: ['surface-member-unidentified'], security: true },
  { key: 'idp-link-conflict', messageType: 'idp-link-conflict', templates: ['idp-link-conflict'], security: true },
  { key: 'idp-answer-unclear', messageType: 'idp-answer-unclear', templates: ['idp-answer-unclear'], security: true },
  { key: 'clean-copy-run', messageType: 'clean_copy_run', templates: ['clean-copy-run'], security: false },
  { key: 'telephony-call-limit', messageType: 'telephony-call-limit', templates: ['telephony-call-limit'], security: false },
  { key: 'required-fan-out-undeclared', messageType: 'required-fan-out-undeclared', templates: ['required-fan-out-undeclared'], security: false },
  // VISITOR-RAISED (13.11): it exists because a visitor registered, so only the registration writer may put it, and the run renders
  // it from its checked fields alone. `registration-notices-coalesced` is the run's one notice past the hour's limit.
  { key: 'registration-awaiting-approval', messageType: 'registration-awaiting-approval', templates: ['registration-awaiting-approval', 'registration-notices-coalesced'], security: false, visitorRaised: true },
  // A MEETING REQUEST WAITING FOR ITS OWNER (DESIGN-MEETING-REQUESTS 2): raised by the meeting scheduler alone, from values it makes
  // (the request id, the start in the owner's time zone, the length, the console link), never the customer's words.
  { key: 'meeting-requested', messageType: 'meeting-requested', templates: ['meeting-requested'], security: false },
  // AN ACCEPTED MEETING'S TIMERS (DESIGN-MEETING-REQUESTS 4): raised by the router of the request's classification alone, from the
  // request it read back (its id, the start in the owner's time zone, the length), never the customer's words.
  { key: 'meeting-reminder', messageType: 'meeting-reminder', templates: ['meeting-reminder'], security: false },
  { key: 'meeting-no-show', messageType: 'meeting-no-show', templates: ['meeting-no-show'], security: false },
  // THE CUSTOMER WITHDREW A REQUEST OR CANCELLED A MEETING (DESIGN-MEETING-REQUESTS 4): raised by the meeting scheduler alone.
  { key: 'meeting-withdrawn-by-customer', messageType: 'meeting-withdrawn-by-customer', templates: ['meeting-withdrawn-by-customer'], security: false },
  { key: 'meeting-cancelled-by-customer', messageType: 'meeting-cancelled-by-customer', templates: ['meeting-cancelled-by-customer'], security: false },
];

/** An operational notice by its key, or undefined for a security notice or an unknown key. */
export function switchableNotice(key: unknown): AdminNoticeType | undefined {
  return ADMIN_NOTICE_TYPES.find((t) => t.key === key && !t.security);
}

/** The parameter holding an operational notice's rule state, `ENABLED` or `DISABLED`, which no stack owns. */
export function adminNoticeStateParam(ssmRoot: string, key: string): string {
  return `${ssmRoot}/admin-notices/${key}/state`;
}

/** The name of a notice's rule, outside the trigger service's rule prefix (`<prefix>-*-trigger-*`). */
export function adminNoticeRuleName(stackPrefix: string, key: string): string {
  return `${stackPrefix}-admin-notice-${key}`;
}

export const NOTICE_STATES = ['ENABLED', 'DISABLED'] as const;

/**
 * THE ADMIN NOTICE BUS'S NAME, from the instance's name alone (DESIGN-EVENT-TARGETS 13.2): every raiser already carries its instance
 * (`ALERT_INSTANCE`), so it names the bus with no variable of its own, and the stacks name it from the same instance.
 */
export const adminNoticeBusNameOf = (instance: string): string => `${instance}-admin-notices`;

/** The namespace of the admin notice path's own health metrics, which AdminServices alarms on (DESIGN-EVENT-TARGETS 13.1). */
export const ADMIN_NOTICE_METRICS_NAMESPACE = 'AgentEchelon/AdminNotices';
