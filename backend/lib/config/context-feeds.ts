/**
 * CONTEXT FEEDS (`contextFeeds` in deploy.config.json, the `context-feeds` capability): a table the deployment already keeps,
 * such as a site's blog posts, kept as company context on its own.
 *
 * Each feed names a DynamoDB table and its stream. A change on the stream re-reads the table and writes, for each rule, the
 * items the rule selects as documents under `context/<classification>/<feed id>/`, an index of them, and the feed's lines of
 * the feeds' digest part, `context/<classification>/_digest.feeds.json`, which the context loader reads beside the classification's
 * digest. A feed writes only under its own prefix and replaces only its own lines of the feeds' part (each line names its feed), so
 * it never overwrites a document or a digest another writer keeps, and an item a rule does not select (a draft, a post of another visibility) is never written where that classification
 * reads it (the prefix is the boundary, as for every company document).
 *
 * Synth refuses a feed whose id, table, stream, field names, link or rules are malformed, or a rule naming a classification the
 * deployment does not declare.
 */
import { contextJson } from './context-json';

export interface ContextFeedFields {
  /** The item's id, unique in the table; it names the item's documents and fills `{id}` in the link. */
  id: string;
  title: string;
  /** The text: markdown or plain. A long one is split at its own `##` and `###` headings, then at paragraphs. */
  body: string;
  date?: string;
  tags?: string;
  excerpt?: string;
}

export interface ContextFeedRule {
  classification: string;
  /** Item attributes and the values selected, all of which must hold. An item missing an attribute is not selected. */
  where: Record<string, string[]>;
}

export interface ContextFeed {
  /** Lowercase; names the feed's prefix, its documents and its digest part. */
  id: string;
  /** How a document is titled in the digest, such as `Blog`. */
  label: string;
  /** Who the items are by or about, for the index's digest line, such as `the site`. */
  owner?: string;
  table: string;
  streamArn: string;
  fields: ContextFeedFields;
  /** An `https:` link to an item, with `{id}`; absent, no link is written. */
  link?: string;
  rules: ContextFeedRule[];
}

export const CONTEXT_FEED_ID = /^[a-z][a-z0-9-]{1,30}$/;
const TABLE_NAME = /^[A-Za-z0-9_.-]{3,255}$/;
const STREAM_ARN = /^arn:aws[a-z-]*:dynamodb:[a-z]{2}(-[a-z]+)+-\d:\d{12}:table\/[A-Za-z0-9_.-]{3,255}\/stream\/[0-9T:.-]+$/;
const ATTRIBUTE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The prefix a feed writes a classification's documents under. */
export const feedPrefix = (classification: string, feedId: string): string => `context/${classification}/${feedId}/`;
/** The feeds' digest part for a classification, read beside `context/<classification>/_digest.json`: one file, each line naming its feed. */
export const FEEDS_DIGEST_FILE = '_digest.feeds.json';
export const feedDigestKey = (classification: string): string => `context/${classification}/${FEEDS_DIGEST_FILE}`;

/** Every problem with the declared feeds; empty when they are well formed. */
export function contextFeedErrors(feeds: unknown, classifications: readonly string[]): string[] {
  if (feeds === undefined) return [];
  if (!Array.isArray(feeds)) return ['contextFeeds must be a list'];
  const errors: string[] = [];
  const ids = new Set<string>();
  feeds.forEach((f: Partial<ContextFeed>, i) => {
    const at = `contextFeeds[${i}]${f?.id ? ` (${f.id})` : ''}`;
    if (!f || typeof f !== 'object') { errors.push(`${at}: not an object`); return; }
    if (typeof f.id !== 'string' || !CONTEXT_FEED_ID.test(f.id)) errors.push(`${at}: id must match ${CONTEXT_FEED_ID}`);
    else if (ids.has(f.id)) errors.push(`${at}: id is declared twice`);
    else ids.add(f.id);
    if (typeof f.label !== 'string' || !f.label.trim() || f.label.length > 40) errors.push(`${at}: label must be 1 to 40 characters`);
    if (f.owner !== undefined && (typeof f.owner !== 'string' || f.owner.length > 80)) errors.push(`${at}: owner must be at most 80 characters`);
    if (typeof f.table !== 'string' || !TABLE_NAME.test(f.table)) errors.push(`${at}: table must be a DynamoDB table name`);
    if (typeof f.streamArn !== 'string' || !STREAM_ARN.test(f.streamArn)) errors.push(`${at}: streamArn must be the table's stream ARN`);
    else if (typeof f.table === 'string' && !f.streamArn.includes(`:table/${f.table}/stream/`)) errors.push(`${at}: streamArn is not the stream of ${f.table}`);
    const fields = f.fields as Partial<ContextFeedFields> | undefined;
    if (!fields || typeof fields !== 'object') errors.push(`${at}: fields are required`);
    else {
      for (const k of ['id', 'title', 'body'] as const) if (typeof fields[k] !== 'string' || !ATTRIBUTE.test(fields[k]!)) errors.push(`${at}: fields.${k} must be an attribute name`);
      for (const k of ['date', 'tags', 'excerpt'] as const) if (fields[k] !== undefined && (typeof fields[k] !== 'string' || !ATTRIBUTE.test(fields[k]!))) errors.push(`${at}: fields.${k} must be an attribute name`);
    }
    if (f.link !== undefined) {
      let ok = false;
      try { ok = typeof f.link === 'string' && f.link.includes('{id}') && new URL(f.link.replace('{id}', 'x')).protocol === 'https:'; } catch { ok = false; }
      if (!ok) errors.push(`${at}: link must be an https URL with {id}`);
    }
    if (!Array.isArray(f.rules) || f.rules.length === 0) errors.push(`${at}: rules must name at least one classification`);
    else {
      const seen = new Set<string>();
      f.rules.forEach((r: Partial<ContextFeedRule>, j) => {
        const rat = `${at}.rules[${j}]`;
        if (typeof r?.classification !== 'string' || !classifications.includes(r.classification)) errors.push(`${rat}: classification ${String(r?.classification)} is not declared`);
        else if (seen.has(r.classification)) errors.push(`${rat}: ${r.classification} has two rules`);
        else seen.add(r.classification);
        const where = r?.where;
        if (!where || typeof where !== 'object' || Array.isArray(where) || Object.keys(where).length === 0) {
          // A RULE SELECTS: one that selected everything would write a draft wherever the table holds one.
          errors.push(`${rat}: where must name at least one attribute and its values`);
        } else {
          for (const [attr, values] of Object.entries(where)) {
            if (!ATTRIBUTE.test(attr)) errors.push(`${rat}: where.${attr} is not an attribute name`);
            if (!Array.isArray(values) || values.length === 0 || values.some((v) => typeof v !== 'string')) errors.push(`${rat}: where.${attr} must list string values`);
          }
        }
      });
    }
  });
  return errors;
}

/** The declared feeds from the context value, or a refusal naming every problem. */
export function parseContextFeeds(raw: unknown, classifications: readonly string[]): ContextFeed[] {
  const value = contextJson(raw);
  const errors = contextFeedErrors(value, classifications);
  if (errors.length) throw new Error(`contextFeeds is refused:\n  ${errors.join('\n  ')}`);
  return (value ?? []) as ContextFeed[];
}
