/**
 * WHAT A CONTEXT FEED WRITES (`lib/config/context-feeds.ts`): for one rule, the items it selects as documents, an index of them
 * and the feed's digest part. Pure, so what a classification may read is decided here and tested without a bucket.
 */
import type { ContextFeed, ContextFeedRule } from '../../../lib/config/context-feeds';
import { feedDigestKey, feedPrefix } from '../../../lib/config/context-feeds';

/** `load_company_context` cuts a document at 8,000 characters; a part stays under it with room for its fields. */
export const FEED_PART_CHARS = 6_400;

export interface FeedDigestEntry { file: string; title: string; description: string; classification: string; feed: string }
export interface FeedOutput { prefix: string; documents: { key: string; body: string }[]; digestKey: string; digest: FeedDigestEntry[] }

type Item = Record<string, unknown>;

const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const tagsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : v instanceof Set ? [...v].filter((t): t is string => typeof t === 'string') : []);

/** True when every attribute the rule names holds one of its values. An item missing one is not selected. */
export function selects(rule: ContextFeedRule, item: Item): boolean {
  return Object.entries(rule.where).every(([attr, values]) => typeof item[attr] === 'string' && values.includes(item[attr] as string));
}

/** A file-name-safe id: the basename must be unique in the classification, and an id is never a path. */
const safeId = (id: string): string => id.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

function cleanMarkdown(md: string): string {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A long text split at its own `##` and `###` headings, then a section too long alone at its paragraphs. */
export function splitText(body: string): { headings: string[]; text: string }[] {
  if (body.length <= FEED_PART_CHARS) return [{ headings: [], text: body }];
  const sections: { heading: string; text: string }[] = [];
  let cur = { heading: '', lines: [] as string[] };
  for (const line of body.split('\n')) {
    if (/^#{2,3} .+/.test(line) && cur.lines.join('\n').trim()) { sections.push({ heading: cur.heading, text: cur.lines.join('\n') }); cur = { heading: line.replace(/^#+\s*/, '').trim(), lines: [] }; }
    else if (/^#{2,3} .+/.test(line)) cur.heading = line.replace(/^#+\s*/, '').trim();
    cur.lines.push(line);
  }
  sections.push({ heading: cur.heading, text: cur.lines.join('\n') });
  // A section longer than a part is cut at blank lines; a paragraph longer than a part is cut at the limit.
  const pieces: { heading: string; text: string }[] = [];
  for (const s of sections) {
    if (s.text.length <= FEED_PART_CHARS) { pieces.push(s); continue; }
    let chunk = '';
    const paragraphs = s.text.split(/\n\s*\n/).flatMap((p) => (p.length <= FEED_PART_CHARS ? [p] : p.match(new RegExp(`[\\s\\S]{1,${FEED_PART_CHARS}}`, 'g')) ?? []));
    for (const p of paragraphs) {
      if (chunk && chunk.length + p.length + 2 > FEED_PART_CHARS) { pieces.push({ heading: s.heading, text: chunk }); chunk = ''; }
      chunk = chunk ? `${chunk}\n\n${p}` : p;
    }
    if (chunk) pieces.push({ heading: s.heading, text: chunk });
  }
  // Pieces are packed into parts, each under the limit.
  const parts: { headings: string[]; text: string }[] = [];
  let part = { headings: [] as string[], text: '' };
  for (const p of pieces) {
    if (part.text && part.text.length + p.text.length + 2 > FEED_PART_CHARS) { parts.push(part); part = { headings: [], text: '' }; }
    part.text = part.text ? `${part.text}\n\n${p.text}` : p.text;
    if (p.heading && !part.headings.includes(p.heading)) part.headings.push(p.heading);
  }
  if (part.text) parts.push(part);
  return parts;
}

/** What one rule writes: each selected item's documents, the index, and the digest part. */
export function renderFeed(feed: ContextFeed, rule: ContextFeedRule, items: readonly Item[], at: Date = new Date()): FeedOutput {
  const prefix = feedPrefix(rule.classification, feed.id);
  const f = feed.fields;
  const linkOf = (id: string) => (feed.link ? feed.link.replace('{id}', encodeURIComponent(id)) : undefined);
  const documents: { key: string; body: string }[] = [];
  const digest: Omit<FeedDigestEntry, 'feed'>[] = [];
  const index: Record<string, unknown>[] = [];
  const chosen = items
    .filter((item) => selects(rule, item) && text(item[f.id]) && safeId(text(item[f.id])))
    .sort((a, b) => (f.date ? text(b[f.date]).localeCompare(text(a[f.date])) : 0));
  for (const item of chosen) {
    const id = text(item[f.id]);
    const name = `${feed.id}-${safeId(id)}`;
    const title = text(item[f.title]) || id;
    const url = linkOf(id);
    const parts = splitText(cleanMarkdown(text(item[f.body])));
    const files: string[] = [];
    parts.forEach((p, i) => {
      const file = parts.length === 1 ? `${name}.json` : `${name}-${i + 1}.json`;
      documents.push({
        key: `${prefix}${file}`,
        body: JSON.stringify({
          title,
          ...(parts.length > 1 ? { part: `${i + 1} of ${parts.length}` } : {}),
          ...(url ? { url } : {}),
          ...(f.date && text(item[f.date]) ? { date: text(item[f.date]) } : {}),
          ...(f.tags && tagsOf(item[f.tags]).length ? { tags: tagsOf(item[f.tags]) } : {}),
          content: p.text.trim(),
        }, null, 2),
      });
      const where = parts.length === 1 ? 'Full text' : `Part ${i + 1} of ${parts.length}: ${p.headings.join('; ').slice(0, 160) || 'the opening'}`;
      digest.push({
        file,
        title: `${feed.label}: ${title}${parts.length === 1 ? '' : ` (${i + 1}/${parts.length})`}`,
        description: `${where}.${url ? ` Link ${url}` : ''}`,
        classification: rule.classification,
      });
      files.push(file);
    });
    index.push({
      title,
      ...(url ? { url } : {}),
      ...(f.date && text(item[f.date]) ? { date: text(item[f.date]) } : {}),
      ...(f.tags && tagsOf(item[f.tags]).length ? { tags: tagsOf(item[f.tags]) } : {}),
      ...(f.excerpt && text(item[f.excerpt]) ? { excerpt: text(item[f.excerpt]) } : {}),
      files,
    });
  }
  const indexFile = `${feed.id}-index.json`;
  documents.push({ key: `${prefix}${indexFile}`, body: JSON.stringify({ title: `${feed.label} index`, generatedAt: at.toISOString(), items: index }, null, 2) });
  digest.push({
    file: indexFile,
    title: `${feed.label} index`,
    description: `Every ${feed.label.toLowerCase()} item${feed.owner ? ` from ${feed.owner}` : ''} this conversation may read (${index.length}), with links. Read this first for a question about them.`,
    classification: rule.classification,
  });
  return { prefix, documents, digestKey: feedDigestKey(rule.classification), digest: digest.map((e) => ({ ...e, feed: feed.id })) };
}
