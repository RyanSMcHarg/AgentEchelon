/**
 * A CONTEXT FEED WRITES ONLY WHAT EACH CLASSIFICATION MAY READ (`lib/config/context-feeds.ts`, the `context-feeds` capability).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { contextFeedErrors, type ContextFeed } from '../lib/config/context-feeds';
import { FEED_PART_CHARS, renderFeed, splitText } from '../lambda/src/lib/context-feed-render';
import { feedsFor, syncFeed } from '../lambda/src/context-feed';
import { digestKeysUnder } from '../lambda/src/lib/company-context';
import { ContextFeedsStack } from '../lib/stacks/context-feeds-stack';
import { capabilityDefinition } from '../lib/config/capabilities';

const STREAM = 'arn:aws:dynamodb:us-east-1:111122223333:table/site-posts/stream/2025-01-01T00:00:00.000';
const BLOG: ContextFeed = {
  id: 'blog',
  label: 'Blog',
  owner: 'the site',
  table: 'site-posts',
  streamArn: STREAM,
  fields: { id: 'slug', title: 'title', body: 'content', date: 'publishedAt', tags: 'tags', excerpt: 'excerpt' },
  link: 'https://site.example/blog/{id}',
  rules: [
    { classification: 'guest', where: { status: ['published'], visibility: ['public'] } },
    { classification: 'customer', where: { status: ['published'], visibility: ['public', 'private'] } },
  ],
};
const ITEMS = [
  { slug: 'open-post', title: 'Open', content: 'Public words', status: 'published', visibility: 'public', publishedAt: '2026-02-01', tags: ['aws'] },
  { slug: 'members-post', title: 'Members', content: 'Private words', status: 'published', visibility: 'private', publishedAt: '2026-03-01' },
  { slug: 'draft-post', title: 'Draft', content: 'Unfinished words', status: 'draft', visibility: 'public' },
  { slug: 'no-visibility', title: 'Unmarked', content: 'Unmarked words', status: 'published' },
];

describe('the declaration', () => {
  it('admits a well-formed feed', () => {
    expect(contextFeedErrors([BLOG], ['guest', 'customer'])).toEqual([]);
    expect(contextFeedErrors(undefined, [])).toEqual([]);
  });

  it.each([
    ['an id that is not lowercase', { id: 'Blog' }, /id must match/],
    ['a stream of another table', { streamArn: STREAM.replace('site-posts', 'other') }, /not the stream of site-posts/],
    ['a link that is not https', { link: 'http://site.example/{id}' }, /link must be an https URL/],
    ['a link without {id}', { link: 'https://site.example/blog' }, /link must be an https URL/],
    ['a rule that selects everything', { rules: [{ classification: 'guest', where: {} }] }, /where must name at least one attribute/],
    ['a classification not declared', { rules: [{ classification: 'premium', where: { status: ['published'] } }] }, /premium is not declared/],
    ['an attribute name that is not one', { fields: { ...BLOG.fields, body: 'content.text' } }, /fields.body must be an attribute name/],
  ])('DENY: %s is refused', (_what, change, error) => {
    expect(contextFeedErrors([{ ...BLOG, ...change }], ['guest', 'customer']).join('\n')).toMatch(error);
  });

  it('DENY: two feeds with one id are refused', () => {
    expect(contextFeedErrors([BLOG, BLOG], ['guest', 'customer']).join('\n')).toMatch(/declared twice/);
  });
});

describe('what a rule selects', () => {
  const guest = renderFeed(BLOG, BLOG.rules[0], ITEMS, new Date('2026-12-05T00:00:00Z'));
  const customer = renderFeed(BLOG, BLOG.rules[1], ITEMS);
  const keys = (out: typeof guest) => out.documents.map((d) => d.key);

  it('writes each selected item under the classification\'s feed prefix, with an index and a digest part', () => {
    expect(keys(guest)).toEqual(['context/guest/blog/blog-open-post.json', 'context/guest/blog/blog-index.json']);
    expect(guest.digestKey).toBe('context/guest/_digest.feeds.json');
    expect(guest.digest.map((e) => [e.file, e.feed])).toEqual([['blog-open-post.json', 'blog'], ['blog-index.json', 'blog']]);
    expect(JSON.parse(guest.documents[0].body)).toMatchObject({ title: 'Open', url: 'https://site.example/blog/open-post', content: 'Public words', tags: ['aws'] });
    expect(keys(customer)).toEqual(['context/customer/blog/blog-members-post.json', 'context/customer/blog/blog-open-post.json', 'context/customer/blog/blog-index.json']);
  });

  it('DENY: a draft, a post of another visibility and a post with no visibility are never written where the guest reads', () => {
    const all = guest.documents.map((d) => d.body).join('\n');
    for (const words of ['Private words', 'Unfinished words', 'Unmarked words']) expect(all).not.toContain(words);
    expect(customer.documents.map((d) => d.body).join('\n')).not.toContain('Unfinished words');
  });

  it('DENY: an id shaped like a path names a file, never another prefix', () => {
    const out = renderFeed(BLOG, BLOG.rules[0], [{ ...ITEMS[0], slug: '../../customer/x' }]);
    expect(keys(out).every((k) => k.startsWith('context/guest/blog/'))).toBe(true);
    expect(keys(out)[0]).toBe('context/guest/blog/blog-customer-x.json');
  });

  it('splits a long text at its own headings, every part under the limit', () => {
    const body = ['## One', 'a'.repeat(4000), '## Two', 'b'.repeat(4000), '## Three', 'c'.repeat(9000)].join('\n\n');
    const parts = splitText(body);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.every((p) => p.text.length <= FEED_PART_CHARS)).toBe(true);
    expect(parts.map((p) => p.text).join('')).toContain('a'.repeat(4000));
    expect(parts[0].headings).toEqual(['One']);
  });
});

describe('the sync', () => {
  const fakes = (items: Record<string, unknown>[], existing: string[], digests: Record<string, unknown[]> = {}) => {
    const puts: string[] = [];
    const bodies: Record<string, string> = {};
    const deletes: string[] = [];
    const doc = { send: async () => ({ Items: items }) };
    const s3 = {
      send: async (c: { constructor: { name: string }; input: any }) => {
        if (c.constructor.name === 'PutObjectCommand') { puts.push(c.input.Key); bodies[c.input.Key] = c.input.Body; }
        if (c.constructor.name === 'GetObjectCommand') {
          if (!(c.input.Key in digests)) throw Object.assign(new Error('absent'), { name: 'NoSuchKey' });
          return { Body: { transformToString: async () => JSON.stringify(digests[c.input.Key]) } };
        }
        if (c.constructor.name === 'DeleteObjectsCommand') deletes.push(...c.input.Delete.Objects.map((o: { Key: string }) => o.Key));
        if (c.constructor.name === 'ListObjectsV2Command') return { Contents: existing.filter((k) => k.startsWith(c.input.Prefix)).map((Key) => ({ Key })) };
        return {};
      },
    };
    return { puts, deletes, bodies, deps: { doc, s3, bucket: 'company' } };
  };

  it('writes what each rule selects, deletes what the table no longer selects, and writes the digest part last', async () => {
    const f = fakes(ITEMS, ['context/guest/blog/blog-unpublished.json', 'context/guest/blog/blog-open-post.json']);
    await syncFeed(BLOG, f.deps);
    expect(f.deletes).toEqual(['context/guest/blog/blog-unpublished.json']);
    const guestPuts = f.puts.filter((k) => k.startsWith('context/guest/'));
    expect(guestPuts[guestPuts.length - 1]).toBe('context/guest/_digest.feeds.json');
    expect(f.puts.every((k) => k.startsWith('context/guest/blog/') || k.startsWith('context/customer/blog/') || /\/_digest\.feeds\.json$/.test(k))).toBe(true);
  });

  it('replaces only its own lines of the feeds\' digest part, keeping every other feed\'s', async () => {
    const f = fakes(ITEMS, [], { 'context/guest/_digest.feeds.json': [
      { file: 'blog-old.json', feed: 'blog' },
      { file: 'blog-x-kept.json', feed: 'blog-x' },
    ] });
    await syncFeed(BLOG, f.deps);
    const lines = JSON.parse(f.bodies['context/guest/_digest.feeds.json']) as { file: string; feed: string }[];
    expect(lines.map((l) => l.file)).toEqual(['blog-x-kept.json', 'blog-open-post.json', 'blog-index.json']);
  });

  it('DENY: a digest part the role was refused is never taken for an absent one: the sync stops before overwriting it', async () => {
    const f = fakes(ITEMS, []);
    const send = f.deps.s3.send;
    f.deps.s3.send = async (c: { constructor: { name: string }; input: any }) => {
      if (c.constructor.name === 'GetObjectCommand') throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      return send(c);
    };
    await expect(syncFeed(BLOG, f.deps)).rejects.toThrow('denied');
    expect(f.puts.some((k) => /_digest\.feeds\.json$/.test(k))).toBe(false);
  });

  it('syncs the feed a stream batch came from, or the one the deploy names', () => {
    expect(feedsFor({ Records: [{ eventSourceARN: STREAM }] }, [BLOG])).toEqual([BLOG]);
    expect(feedsFor({ feed: 'blog' }, [BLOG])).toEqual([BLOG]);
    expect(feedsFor({ Records: [{ eventSourceARN: STREAM.replace('site-posts', 'other') }] }, [BLOG])).toEqual([]);
  });
});

describe('the loader reads the feeds\' digest part', () => {
  it('beside the classification\'s own digest, under the same prefix', () => {
    expect(digestKeysUnder('context/guest/')).toEqual(['context/guest/_digest.json', 'context/guest/_digest.feeds.json']);
  });
});

describe('the feed\'s stack', () => {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const template = Template.fromStack(new ContextFeedsStack(app, 'ContextFeeds', {
    env: { account: '111122223333', region: 'us-east-1' }, feeds: [BLOG], companyBucketName: 'company',
  }));
  const statements = Object.values(template.findResources('AWS::IAM::Policy'))
    .flatMap((r) => r.Properties.PolicyDocument.Statement as { Sid?: string; Action: string | string[]; Resource: unknown; Condition?: unknown }[]);
  // The partition is a token in the template; read as the literal ARN it resolves to here.
  const literal = (v: unknown): unknown => JSON.parse(JSON.stringify(v).replace(/\{"Fn::Join":\["",\["arn:",\{"Ref":"AWS::Partition"\},"([^"]*)"\]\]\}/g, '"arn:aws$1"'));
  const bySid = (sid: string) => { const st = statements.find((s) => s.Sid === sid)!; return { ...st, Resource: literal(st.Resource) }; };

  it('is invoked by the table\'s stream', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', { EventSourceArn: STREAM, StartingPosition: 'LATEST' });
  });

  it('DENY: writes only under each rule\'s feed prefix and digest part, and lists only those prefixes', () => {
    expect(bySid('WriteOnlyEachFeedsOwnDocuments').Resource).toEqual(['arn:aws:s3:::company/context/guest/blog/*', 'arn:aws:s3:::company/context/customer/blog/*']);
    expect(bySid('WriteOnlyEachFeedsDigestPart').Resource).toEqual(['arn:aws:s3:::company/context/guest/_digest.feeds.json', 'arn:aws:s3:::company/context/customer/_digest.feeds.json']);
    expect(bySid('ListOnlyEachFeedsPrefix').Condition).toEqual({ StringLike: { 's3:prefix': ['context/guest/blog/*', 'context/customer/blog/*'] } });
    // AN ABSENT DIGEST PART READS AS NoSuchKey, never AccessDenied: the role lists each part's own key, exactly, and nothing beside it.
    expect(bySid('ListOnlyEachFeedsDigestPartKey')).toMatchObject({
      Action: 's3:ListBucket', Resource: 'arn:aws:s3:::company',
      Condition: { StringEquals: { 's3:prefix': ['context/guest/_digest.feeds.json', 'context/customer/_digest.feeds.json'] } },
    });
    expect(bySid('ScanEachFeedsTable').Resource).toEqual('arn:aws:dynamodb:us-east-1:111122223333:table/site-posts');
    // No read of the company documents, and no other write.
    const s3Actions = statements.flatMap((s) => [s.Action].flat()).filter((a) => a.startsWith('s3:'));
    expect(new Set(s3Actions)).toEqual(new Set(['s3:PutObject', 's3:DeleteObject', 's3:ListBucket', 's3:GetObject']));
    // The one read is of the feeds' digest part, never a company document.
    expect(statements.filter((s) => [s.Action].flat().includes('s3:GetObject')).map((s) => s.Sid)).toEqual(['WriteOnlyEachFeedsDigestPart']);
  });

  it('needs no attach point on the processor, whose loader always reads the feeds\' part', () => {
    expect(capabilityDefinition('context-feeds')!.attaches).toEqual([]);
    expect(readFileSync(join(__dirname, '..', 'lib', 'stacks', 'assistant-profile-stack.ts'), 'utf8')).not.toContain("includes('context-feeds')");
  });
});
