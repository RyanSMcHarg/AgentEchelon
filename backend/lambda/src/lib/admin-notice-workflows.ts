/**
 * THE ADMIN NOTICE WORKFLOWS (DESIGN-EVENT-TARGETS 13.5): one shipped workflow per notice type, `notice-<key>`, each one `send`
 * of the type's template into the admin notifications conversation, as the admin assistant.
 *
 * A security notice's workflow is fixed: the run always runs the shipped one, and Validate refuses a version's workflow naming
 * its key. An operational notice's workflow may be replaced by the admin assistant's version. `fixed` is derived from the
 * catalog's `security`, never listed by name, so a security type a later release adds is fixed without a second edit.
 *
 * WHICH TEMPLATE A SEND SAYS. A type may list more than one template (the membership audit's two findings), and the raiser
 * names the one that fits (`words.name`). The run says the raiser's template wherever the step's template is one of the type's
 * and the raiser's is too, which is how the shipped membership audit workflow says either finding with one step.
 */
import { ADMIN_NOTICE_TYPES, type AdminNoticeType } from './admin-notice-types.js';
import { ADMIN_NOTICE_EVENT, type EventWorkflow } from './event-workflow.js';

/** A shipped admin notice workflow: the workflow, its key, and whether no version may replace it. */
export interface ShippedAdminNoticeWorkflow {
  name: string;
  key: string;
  fixed: boolean;
  workflow: EventWorkflow;
}

/** The shipped workflow's name for a notice type. */
export const adminNoticeWorkflowName = (key: string): string => `notice-${key}`;

/** One send of the type's first template, then the run's end. */
function shippedFor(t: AdminNoticeType): ShippedAdminNoticeWorkflow {
  return {
    name: adminNoticeWorkflowName(t.key),
    key: t.key,
    fixed: t.security,
    workflow: {
      on: ADMIN_NOTICE_EVENT,
      notice: t.key,
      initial: 'tell',
      states: {
        tell: { send: { to: 'room', template: t.templates[0] }, onSuccess: 'told', onFailure: 'untold' },
        told: { disposition: 'success' },
        untold: { disposition: 'failure' },
      },
    },
  };
}

export const SHIPPED_ADMIN_NOTICE_WORKFLOWS: Readonly<Record<string, ShippedAdminNoticeWorkflow>> = Object.freeze(
  Object.fromEntries(ADMIN_NOTICE_TYPES.map((t) => [t.key, shippedFor(t)])),
);

/**
 * THE TEMPLATE A NOTICE'S SEND SAYS: the raiser's own (`words.name`) where it and the step's template are both the type's,
 * else the step's where it is the type's, else the raiser's or the type's first. A name outside the type's list is never said,
 * whoever wrote it.
 */
export function noticeTemplateFor(type: AdminNoticeType, stepTemplate: string, raiserTemplate: unknown): string {
  const listed = (n: unknown): n is string => typeof n === 'string' && type.templates.includes(n);
  if (listed(stepTemplate)) return listed(raiserTemplate) ? raiserTemplate : stepTemplate;
  return listed(raiserTemplate) ? raiserTemplate : type.templates[0];
}
