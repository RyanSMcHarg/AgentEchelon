/**
 * A CONTEXT FEED'S SYNC (`lib/config/context-feeds.ts`): on a change to the feed's table, read the table and rewrite what each
 * rule selects under that classification's feed prefix, then the feed's lines of the feeds' digest part.
 *
 * Invoked by the table's stream (any change re-reads the whole table, so a deletion and an unpublish are kept as surely as an
 * edit) and once by the deployment (`{ feed }`), so a feed is current from its first deploy. A document under the prefix the
 * table no longer selects is deleted. The function writes only under its feeds' prefixes and the feeds' digest part (its role's grant), and runs one invocation at a
 * time (reserved concurrency 1), so two feeds never rewrite the digest part at once.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { ContextFeed } from '../../lib/config/context-feeds';
import { renderFeed } from './lib/context-feed-render.js';

type Sender = { send(command: unknown): Promise<any> };
export interface FeedDeps { doc: Sender; s3: Sender; bucket: string; now?: () => Date }

const FEEDS: ContextFeed[] = JSON.parse(process.env.CONTEXT_FEEDS || '[]');

async function scanAll(table: string, doc: Sender): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new ScanCommand({ TableName: table, ...(start ? { ExclusiveStartKey: start } : {}) }));
    items.push(...((page.Items ?? []) as Record<string, unknown>[]));
    start = page.LastEvaluatedKey;
  } while (start);
  return items;
}

async function keysUnder(prefix: string, deps: FeedDeps): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await deps.s3.send(new ListObjectsV2Command({ Bucket: deps.bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }));
    for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

/**
 * The digest part's lines of every feed but `feedId`; absent reads as none. S3 answers an absent part with NoSuchKey because the role
 * may list the part's own key (`ListOnlyEachFeedsDigestPartKey`); any other refusal is thrown, never taken for an empty part.
 */
async function otherFeedsLines(key: string, feedId: string, deps: FeedDeps): Promise<Record<string, unknown>[]> {
  try {
    const out = await deps.s3.send(new GetObjectCommand({ Bucket: deps.bucket, Key: key }));
    const lines = JSON.parse((await out.Body?.transformToString('utf-8')) || '[]');
    return Array.isArray(lines) ? lines.filter((l) => l && typeof l === 'object' && l.feed !== feedId) : [];
  } catch (err) {
    if ((err as { name?: string })?.name === 'NoSuchKey') return [];
    throw err;
  }
}

/** Rewrites one feed: every rule's documents, the stale ones removed, then its digest part. */
export async function syncFeed(feed: ContextFeed, deps: FeedDeps): Promise<{ classification: string; written: number; removed: number }[]> {
  const items = await scanAll(feed.table, deps.doc);
  const out: { classification: string; written: number; removed: number }[] = [];
  for (const rule of feed.rules) {
    const rendered = renderFeed(feed, rule, items, deps.now?.() ?? new Date());
    for (const d of rendered.documents) {
      await deps.s3.send(new PutObjectCommand({ Bucket: deps.bucket, Key: d.key, Body: d.body, ContentType: 'application/json' }));
    }
    const kept = new Set(rendered.documents.map((d) => d.key));
    const stale = (await keysUnder(rendered.prefix, deps)).filter((k) => !kept.has(k));
    for (let i = 0; i < stale.length; i += 1000) {
      await deps.s3.send(new DeleteObjectsCommand({ Bucket: deps.bucket, Delete: { Objects: stale.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }));
    }
    // THE DIGEST PART LAST, so it never names a document that is not yet written.
    const lines = [...(await otherFeedsLines(rendered.digestKey, feed.id, deps)), ...rendered.digest];
    await deps.s3.send(new PutObjectCommand({ Bucket: deps.bucket, Key: rendered.digestKey, Body: JSON.stringify(lines, null, 2), ContentType: 'application/json' }));
    out.push({ classification: rule.classification, written: rendered.documents.length, removed: stale.length });
  }
  return out;
}

/** The feeds a stream batch names (by its event source ARN), or the one a deploy names. */
export function feedsFor(event: { feed?: string; Records?: { eventSourceARN?: string }[] }, feeds: readonly ContextFeed[]): ContextFeed[] {
  if (typeof event?.feed === 'string') return feeds.filter((f) => f.id === event.feed);
  const sources = new Set((event?.Records ?? []).map((r) => r.eventSourceARN ?? ''));
  // A stream record's source names the stream ARN, the one each feed declares.
  return feeds.filter((f) => [...sources].some((s) => s === f.streamArn || s.startsWith(`${f.streamArn.split('/stream/')[0]}/stream/`)));
}

let deps: FeedDeps | undefined;
export async function handler(event: { feed?: string; Records?: { eventSourceARN?: string }[] }): Promise<void> {
  deps ??= {
    doc: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    s3: new S3Client({}),
    bucket: process.env.CONTEXT_BUCKET || '',
  };
  for (const feed of feedsFor(event, FEEDS)) {
    const result = await syncFeed(feed, deps);
    console.log('[ContextFeed] synced', JSON.stringify({ feed: feed.id, result }));
  }
}
