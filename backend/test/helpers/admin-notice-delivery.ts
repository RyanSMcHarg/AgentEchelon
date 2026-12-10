/**
 * DELIVER AN `ae.alert` AS ITS NOTICE RULE DOES: the rule whose catalog entry matches the event (its `detail-type`, and for an
 * alarm the side of the split its name falls on) hands the run its key and the event, and the run posts it through the real
 * wording and post (`admin-notice-wording.ts`, `deliverAdminNotice`). The run's claim and tag check answer as on a first,
 * correctly tagged delivery, so a test reads what the conversation is told.
 */
import type { AdminNotice, AlertDetail } from '../../lambda/src/lib/admin-notice';
import type { AdminFamilyReader } from '../../lambda/src/lib/admin-notice-templates';
import { ADMIN_NOTICE_TYPES, BOUNDARY_REFUSAL_ALARM_SUFFIX } from '../../lambda/src/lib/admin-notice-types';

type Delivered = { source?: string; 'detail-type'?: string; id?: string; time?: string; detail?: AlertDetail };

/** The catalog key whose rule takes this event, as the rules' patterns choose it. */
export function ruleKeyOf(event: Delivered): string {
  const alarmName = (event.detail?.notice?.extra as { alarmName?: unknown } | undefined)?.alarmName;
  const boundary = typeof alarmName === 'string' && alarmName.endsWith(BOUNDARY_REFUSAL_ALARM_SUFFIX);
  const type = ADMIN_NOTICE_TYPES.find((t) => t.messageType === event['detail-type']
    && (!t.alarms || (t.alarms === 'boundary-refusal') === boundary));
  return type?.key ?? 'uncatalogued';
}

export async function deliverAsTheRule(event: Delivered, readOwn?: AdminFamilyReader): Promise<{ posted: boolean; refused?: string }> {
  const { runAdminNotice } = await import('../../lambda/src/admin-notice-run');
  const { deliverAdminNotice } = await import('../../lambda/src/lib/admin-channel-post');
  const { readAdminFamily } = await import('../../lambda/src/lib/admin-notice-wording');
  return runAdminNotice({
    key: ruleKeyOf(event),
    event: { source: event.source ?? '', 'detail-type': event['detail-type'] ?? '', id: event.id ?? '00000000-0000-0000-0000-000000000001', time: event.time ?? '', detail: event.detail as AlertDetail },
  }, {
    instance: process.env.ALERT_INSTANCE || '',
    channelArn: process.env.ADMIN_ALERT_CHANNEL_ARN || '',
    isTheAdminNotifications: async () => true,
    claim: async () => 'taken',
    markPosted: async () => undefined,
    release: async () => undefined,
    post: (n: AdminNotice) => deliverAdminNotice(n),
    readOwn: readOwn ?? readAdminFamily,
    now: () => Date.now(),
  });
}
