/**
 * THE `surface-refusal` LINES, IN A CLASSIFICATION'S OWN WORDS (integrated edition PLAN, Phase 4a; ADR-062; tenets P5 and D11).
 *
 * What a surface member is told when their message posts nothing (an unlinked account, not a member, removed), the link offer and
 * the app's home are the shipped `surface-refusal` template, which a classification rewords by saving its own template of that name,
 * exactly as it rewords any other shipped message (`templates/<classification>/surface-refusal/`, its pointer under the
 * classification's template path). The default stays the shipped wording.
 *
 * WHICH LINE IS SAID IS DATA: the vend names the form (`unlinked`, `notMember`, ...) from the reason it decided, never from any text.
 *
 * AN OVERRIDE CHANGES ONLY THE WORDS. Each of its lines is taken only where it is plain words: no field or insertion (the shipped
 * template supplies none, so a line can say nothing the platform knows), no link, address or URL, no surface markup or mention, no
 * control character, and within its length. A line that is not is passed over and the shipped line answers for that form alone. The
 * link offer's URL and the sign-in button are added by the vend after the words, never by the template, so no override can drop
 * them or point them elsewhere; and an override with a condition (`when`), which the vend holds no resolver for, or a field, is
 * passed over whole. An override's language variants are not read: its own lines are said.
 */
import type { ParsedTemplate } from '../document-template.js';
import { storedTemplateMisfit } from '../message-template.js';
import { templateLine } from '../message-lines.js';
import { shippedMessageTemplate } from '../shipped-message-templates.js';
import { CLASSIFICATION_OWNER, TemplateNotActiveError, loadTemplate, type TemplateStoreDeps } from '../template-store.js';
import { SURFACE_BUTTON_LABEL_MAX, SURFACE_MODAL_LABEL_MAX } from './surface.js';

export const SURFACE_REFUSAL_TEMPLATE = 'surface-refusal';

/** The forms the vend says, each a section of the template (`chat.<form>`). */
export type SurfaceRefusalForm = 'unlinked' | 'notMember' | 'linkOffer' | 'signIn' | 'removed' | 'home' | 'homeLinked' | 'openAccount'
  | 'modalTitle' | 'modalClose' | 'modalSubmit' | 'modalLoading' | 'modalChoice' | 'modalYes' | 'modalNo' | 'documentRead' | 'documentOpen' | 'documentUnrecorded'
  | 'pressRefused' | 'pressMoved' | 'pressAgain' | 'pressEnded';

/** A button's label is short (the surface's own limit on one); every other line is a few sentences at most. */
const BUTTON_SECTIONS = new Set(['chat.signIn', 'chat.openAccount', 'chat.modalChoice', 'chat.modalYes', 'chat.modalNo', 'chat.documentOpen']);
/** A modal's title, close and submit labels: the surface's own limit on each (Slack: 24 characters). */
const MODAL_LABEL_SECTIONS = new Set(['chat.modalTitle', 'chat.modalClose', 'chat.modalSubmit']);
/** A button's label and a modal's title, close and submit labels are held to the surface's own caps (`surface.ts`). */
export const REFUSAL_BUTTON_MAX = SURFACE_BUTTON_LABEL_MAX;
export const REFUSAL_MODAL_LABEL_MAX = SURFACE_MODAL_LABEL_MAX;
export const REFUSAL_LINE_MAX = 400;

/**
 * Why an override's line may not be said in place of the shipped one, or undefined where it may: plain words, of its length.
 * Each rule keeps the line from carrying anything the shipped line does not: no insertion, no link, no markup, no mention.
 */
export function refusalLineMisfit(section: string, line: unknown): string | undefined {
  if (typeof line !== 'string' || !line.trim()) return 'an empty line';
  if (line.length > (MODAL_LABEL_SECTIONS.has(section) ? REFUSAL_MODAL_LABEL_MAX : BUTTON_SECTIONS.has(section) ? REFUSAL_BUTTON_MAX : REFUSAL_LINE_MAX)) return 'a line over its length';
  if (/[{}]/.test(line)) return 'an insertion';
  // A CONTROL CHARACTER, AND ANY FORMAT CHARACTER (Unicode Cf: zero-width characters, direction marks and overrides, the soft hyphen,
  // the word joiner, the byte order mark), which a reader cannot see and which could split a link the checks below look for.
  if (/[\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(line)) return 'a control, format or direction character';
  const view = linkView(line);
  if (/[<>|@`*_~[\]\\]/.test(view)) return 'surface markup or a mention';
  // A SCHEME OR `www.` THAT STARTS A WORD, in any script: a letter or digit of any script just before it (`Hôtel:`) makes it a word's end.
  if (/:\/\/|(?<![\p{L}\p{N}])www\.|(?<![\p{L}\p{N}])(?:mailto|tel|sms|callto):/iu.test(view)) return 'a link or an address';
  // ANY DOTTED TOKEN A SURFACE COULD AUTO-LINK, whatever its top-level domain: a letter or digit, a dot, then two or more letters,
  // digits or hyphens (`pay-here.xyz`, `bit.ly`, an internationalized domain), or three dotted numbers (an IPv4 address), read in
  // `linkView`. A sentence's own full stop is followed by a space or the end of the line, so plain words pass.
  if (/[\p{L}\p{N}]\.[\p{L}\p{N}][\p{L}\p{N}-]/u.test(view) || /\d\.\d+\.\d/.test(view)) return 'a link or an address';
  return undefined;
}

/** Han, kana and Hangul, and the marks that run on inside them: the scripts whose sentences an ideographic full stop ends. */
const CJK = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}々ー]/u;

/**
 * THE LINE AS A LINK FINDER COULD READ IT: NFKC (full-width letters, digits and the full-width full stop become their plain forms, and
 * the half-width ideographic full stop `｡` the ideographic one), every combining mark removed (so none can stand between a label and its
 * dot; a line with a format character is refused before it is read here), and each ideographic full stop (`。`) read as a dot, except
 * where it stands between two characters of Han, kana or Hangul, where it ends a sentence.
 */
function linkView(line: string): string {
  const chars = Array.from(line.normalize('NFKC').replace(/\p{M}/gu, ''));
  return chars.map((c, i) => (c !== '。' ? c : CJK.test(chars[i - 1] ?? '') && CJK.test(chars[i + 1] ?? '') ? ' ' : '.')).join('');
}

/**
 * THE TEMPLATE THE VEND SAYS ITS LINES FROM: the shipped one, with each of a classification's own lines that passes
 * `refusalLineMisfit` laid over the section it rewords. An override that does not fit the call site (a field, another kind) or
 * carries a condition answers nothing, and the shipped template stands whole.
 */
export function surfaceRefusalTemplate(stored?: ParsedTemplate | null): ParsedTemplate {
  const shipped = shippedMessageTemplate(SURFACE_REFUSAL_TEMPLATE);
  if (!stored || storedTemplateMisfit(stored, shipped) || Object.keys(stored.fields ?? {}).length || stored.when !== undefined) return shipped;
  const sections = { ...(shipped.messageSections ?? {}) };
  for (const [section, line] of Object.entries(stored.messageSections ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(sections, section)) continue;
    if (refusalLineMisfit(section, line)) continue;
    sections[section] = (line as string).trim();
  }
  return { ...shipped, messageSections: sections };
}

/** One line in the form the vend decided, from the template it holds (the classification's words, else the shipped ones). */
export function surfaceRefusalLine(form: SurfaceRefusalForm, template: ParsedTemplate = shippedMessageTemplate(SURFACE_REFUSAL_TEMPLATE)): string {
  return templateLine(SURFACE_REFUSAL_TEMPLATE, { templates: { own: new Map(), classwide: new Map([[SURFACE_REFUSAL_TEMPLATE, template]]) } }, { form });
}

/**
 * The classification's own `surface-refusal`, read through the template store (its pointer, then its body, each cached for the
 * store's pointer TTL), laid over the shipped one. A template the classification has not saved, or one that cannot be read, is the
 * shipped one: a refusal is always said.
 */
export async function loadSurfaceRefusalTemplate(classification: string, deps?: TemplateStoreDeps): Promise<ParsedTemplate> {
  try {
    const { template } = await loadTemplate(classification, { name: SURFACE_REFUSAL_TEMPLATE }, deps, { owner: CLASSIFICATION_OWNER, kind: 'message' });
    return surfaceRefusalTemplate(template);
  } catch (err) {
    if (!(err instanceof TemplateNotActiveError)) console.warn('[surface-refusal] the classification\'s wording could not be read; the shipped lines answer', { err: (err as Error)?.name });
    return surfaceRefusalTemplate(null);
  }
}
