/**
 * A NOTICE IN THE ADMIN ASSISTANT'S WORDS (ADR-062 decision 6): a notice that names its template (`words`) is said from the admin
 * assistant's own template of that name, `templates/admin/_assistants/admin-agent/<name>/`, else the shipped one
 * (`admin-notice-templates.ts`). The wording the event carries is the shipped one, said when no template of the admin assistant's
 * can say it. Read by the admin notice run (`admin-notice-run.ts`), whose role reads that one family and no other.
 */
import type { AdminNotice } from './admin-notice.js';
import {
  ADMIN_NOTICE_ASSISTANT, ADMIN_NOTICE_CLASSIFICATION, adminNoticeTemplate, renderAdminNotice, shippedAdminNotices, type AdminFamilyReader,
} from './admin-notice-templates.js';
import { loadTemplate, TemplateNotActiveError } from './template-store.js';

/** The admin assistant's own template of a name, or undefined when its family holds none active. */
export const readAdminFamily: AdminFamilyReader = async (name) => {
  try {
    const loaded = await loadTemplate(ADMIN_NOTICE_CLASSIFICATION, { name }, undefined, {
      owner: { family: 'assistant', assistant: ADMIN_NOTICE_ASSISTANT }, kind: 'message',
    });
    return loaded.template;
  } catch (err) {
    if (err instanceof TemplateNotActiveError) return undefined;
    throw err;
  }
};

/**
 * THE NOTICE IN THE WORDS IT IS SAID IN: from the template it names, the admin assistant's own before the shipped one, with
 * its values. A notice that names no template the platform ships, or whose template cannot say it, keeps the wording it
 * carries.
 */
export async function wordedNotice(notice: AdminNotice, readOwn: AdminFamilyReader = readAdminFamily): Promise<AdminNotice> {
  const words = notice.words;
  if (!words || typeof words.name !== 'string' || !shippedAdminNotices().has(words.name)
    || !words.values || typeof words.values !== 'object' || Array.isArray(words.values)) return notice;
  const { template, origin } = await adminNoticeTemplate(words.name, readOwn);
  const said = renderAdminNotice(template, words);
  if (!said) {
    console.warn('[admin-notice-wording] the notice\'s template could not say it; its carried wording is posted', { template: words.name, origin });
    return notice;
  }
  return { ...notice, ...said };
}
