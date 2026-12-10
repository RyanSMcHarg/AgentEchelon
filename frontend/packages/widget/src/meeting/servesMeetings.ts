/**
 * WHETHER A WIDGET SESSION MAY HOLD A MEETING: a signed-in session with a bearer, where the deployment serves meetings.
 * Kept apart from the runtime so the panel decides whether to offer a meeting without loading the meeting client.
 *
 * A guest's conversation type has meetings off (SPEC-EMBEDDABLE-WIDGET FR11), and a host-assertion session joins as the
 * person its host named, which the widget does not serve yet.
 */
import { isMeetingEnabled } from '@ae/shared/meeting/services/meetingService.ts';
import type { WidgetSession } from '../session/widgetSession';

export function widgetServesMeetings(session: WidgetSession): boolean {
  return session.kind === 'signed-in' && !!session.bearer && isMeetingEnabled();
}
