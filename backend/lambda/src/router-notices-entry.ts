/**
 * THE ROUTER'S NOTICES FUNCTION (`RouterNotices`, DESIGN-ROUTER-DECOMPOSITION section 4): a line said without a turn
 * (`aeNotice`), by the assistant it names, on that assistant's own session (`sayNotice`). Its role can do nothing but speak, so
 * a caller that only says a line (proactive briefing, call-limit notices, the notice path of the channel-battle API) reaches no
 * workflow and no model. Any other payload is refused before the registry or the integrations are read.
 */
import { type NoticeEvent } from './lib/assistant-notice.js';
import { sayNotice } from './lib/router/router-notices.js';
import { readRouterInputs, refuseEntry, released, entryKeyOf } from './lib/router/router-entry.js';
import { isWarmUp } from './lib/warm-up.js';

export const NOTICES_FUNCTION_KINDS = ['aeNotice'] as const;

export const handler = async (rawEvent: NoticeEvent | Record<string, unknown>): Promise<unknown> => {
  if (isWarmUp(rawEvent)) return {};
  if (entryKeyOf(rawEvent) !== 'aeNotice') return refuseEntry('notices', rawEvent);
  await readRouterInputs(rawEvent, 'notices');
  // Released like a turn, because it adopts the named assistant's session to speak.
  return released(() => sayNotice((rawEvent as NoticeEvent).aeNotice));
};
