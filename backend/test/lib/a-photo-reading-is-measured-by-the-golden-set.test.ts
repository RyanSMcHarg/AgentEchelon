/**
 * A PHOTO READING IS MEASURED BY THE GOLDEN SET (ADR-065 decision 7, SPEC-EVALUATION FR29; field-service PLAN Phase 2).
 *
 * What it proves:
 *  - the upload's `image` column names a file staged for the assistant, and nothing else: a path, another prefix or a file
 *    that is not an image is refused by line; the same request with another image is another case, not a duplicate;
 *  - the key is built by the import from the file name and the assistant it is uploaded for, under the classification and
 *    then the assistant (`golden-images/<classification>/<assistant>/<file>`), never taken whole from the file;
 *  - a run sends the entry's image as the request's attachment, read only from its own classification's and assistant's
 *    staged images; DENY, a key outside them (another classification, another assistant, a conversation's upload) is never read;
 *  - the GoldenRun role reads its own classification's staged images alone;
 *  - the demo's photo entries read as a valid upload for the troubleshooting assistant, one per staged photo.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GOLDEN_IMAGE_FILE, goldenImageKey, goldenImagePrefix, readGoldenUpload } from '../../lambda/src/lib/golden-upload';
import { entryImage } from '../../lambda/src/analytics-aurora/golden-run';
import { fieldServiceIntentPack } from '../../../demo/stratum-company/intent-packs';

const ROOT = path.join(__dirname, '..', '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const INTENTS = new Set(['read_device_photo', 'next_step']);

describe('the image column', () => {
  it('reads an image file name from JSON Lines and CSV, beside the other columns', () => {
    const jsonl = readGoldenUpload('jsonl', '{"intent":"read_device_photo","request":"What unit is this?","image":"nameplate-eg600.jpg"}', INTENTS);
    expect(jsonl).toEqual({ ok: true, entries: [expect.objectContaining({ request: 'What unit is this?', image: 'nameplate-eg600.jpg' })] });
    const csv = readGoldenUpload('csv', 'intent,request,image\nread_device_photo,What unit is this?,nameplate-eg600.jpg\nnext_step,What next?,\n', INTENTS);
    expect(csv.ok && csv.entries.map((e) => e.image)).toEqual(['nameplate-eg600.jpg', null]);
  });

  it('DENY: a path, a file that is not an image, or a value that is not text is refused by its line', () => {
    const lines = ['../profiles/x.jpg', 'attachments/field/c/p/x.jpg', 'x.exe', '.hidden.png'].map((image) => JSON.stringify({ intent: 'read_device_photo', request: `r ${image}`, image }));
    lines.push(JSON.stringify({ intent: 'read_device_photo', request: 'r n', image: 7 }));
    const out = readGoldenUpload('jsonl', lines.join('\n'), INTENTS);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.problems).toEqual([1, 2, 3, 4, 5].map((line) => ({ line, code: 'BAD_IMAGE', field: 'image' })));
  });

  it('the same request with another image is another case; with the same image it is a duplicate', () => {
    const two = readGoldenUpload('jsonl', [
      { intent: 'read_device_photo', request: 'What does this error mean?', image: 'display-e101.jpg' },
      { intent: 'read_device_photo', request: 'What does this error mean?', image: 'display-e210.jpg' },
    ].map((e) => JSON.stringify(e)).join('\n'), INTENTS);
    expect(two.ok).toBe(true);
    const dup = readGoldenUpload('jsonl', [1, 2].map(() => JSON.stringify({ intent: 'read_device_photo', request: 'Same?', image: 'a.png' })).join('\n'), INTENTS);
    expect(!dup.ok && dup.problems).toEqual([{ line: 2, code: 'DUPLICATE', field: 'request' }]);
  });

  it('is keyed under the classification and then the assistant, and the import builds the key itself', () => {
    expect(goldenImagePrefix('field', 'field-assist')).toBe('golden-images/field/field-assist/');
    expect(goldenImageKey('field', 'field-assist', 'nameplate-eg600.jpg')).toBe('golden-images/field/field-assist/nameplate-eg600.jpg');
    for (const bad of ['../x.jpg', 'a/b.jpg', 'x.txt']) expect(goldenImageKey('field', 'field-assist', bad)).toBeNull();
    expect(goldenImageKey('Field', 'field-assist', 'x.jpg')).toBeNull();
    const run = read('lambda/src/analytics-aurora/golden-run.ts');
    expect(run).toMatch(/clean\.entries\.map\(\(e\) => \(e\.image \? goldenImageKey\(classification, assistant, e\.image\) : null\)\)/);
    expect(run).toMatch(/g\.image_key IS NOT DISTINCT FROM e\.image/);
    expect(read('lambda/src/analytics-aurora/schema/107-a-golden-entry-may-carry-an-image.sql')).toMatch(/ADD COLUMN IF NOT EXISTS image_key TEXT/);
  });
});

describe('a run sends the image as the request\'s attachment', () => {
  const prior = process.env.GOLDEN_UPLOAD_BUCKET;
  beforeAll(() => { process.env.GOLDEN_UPLOAD_BUCKET = 'profile-bucket'; });
  afterAll(() => { process.env.GOLDEN_UPLOAD_BUCKET = prior; });

  it('reads an entry\'s staged image from its own assistant\'s prefix, in the format its file names', async () => {
    const reads: string[] = [];
    const img = await entryImage({ image_key: 'golden-images/field/field-assist/nameplate-eg600.jpg' }, 'field', 'field-assist', async (bucket, key) => {
      reads.push(`${bucket}/${key}`);
      return new Uint8Array([1, 2, 3]);
    });
    expect(img).toEqual({ format: 'jpeg', bytes: new Uint8Array([1, 2, 3]) });
    expect(reads).toEqual(['profile-bucket/golden-images/field/field-assist/nameplate-eg600.jpg']);
    expect(await entryImage({ image_key: null }, 'field', 'field-assist', async () => { throw new Error('never read'); })).toBeUndefined();
  });

  it('DENY: a key outside the run\'s own classification and assistant is never read, and the attempt fails rather than answering as text', async () => {
    const reader = jest.fn(async () => new Uint8Array());
    for (const key of [
      'golden-images/standard/field-assist/a.jpg', 'golden-images/field/analyst/a.jpg', 'attachments/field/conv/person/a.jpg',
      'golden-images/field/field-assist/../../standard/x/a.jpg', 'golden-images/field/field-assist/sub/a.jpg',
    ]) {
      await expect(entryImage({ image_key: key }, 'field', 'field-assist', reader)).rejects.toThrow(/outside the staged images/);
    }
    expect(reader).not.toHaveBeenCalled();
    const run = read('lambda/src/analytics-aurora/golden-run.ts');
    expect(run).toMatch(/const imageInput = await entryImage\(entry, classification, assistant\);/);
    expect(run).toMatch(/\.\.\.\(imageInput \? \{ imageInput \} : \{\}\)/);
  });

  it('the GoldenRun role reads its own classification\'s staged images alone', () => {
    expect(read('lib/constructs/classification-archive-functions.ts'))
      .toMatch(/new iam\.PolicyStatement\(\{ actions: \['s3:GetObject'\], resources: \[`\$\{g\.uploadBucketArn\}\/golden-images\/\$\{c\}\/\*`\] \}\)/);
  });
});

describe('the demo\'s photo entries', () => {
  it('upload as five readings for the troubleshooting assistant, one per photo the staged list names', () => {
    const intents = new Set(fieldServiceIntentPack('field-assist').intents.map((i: { key: string }) => i.key));
    const file = fs.readFileSync(path.join(ROOT, '..', 'demo', 'stratum-company', 'golden-set', 'field-assist-photos.jsonl'), 'utf8');
    const out = readGoldenUpload('jsonl', file, intents);
    expect(out.ok).toBe(true);
    const staged = fs.readFileSync(path.join(ROOT, '..', 'demo', 'field-service', 'photos', 'README.md'), 'utf8');
    const listed = [...staged.matchAll(/^\| `([^`]+\.(?:jpg|png))` \|/gm)].map((m) => m[1]).sort();
    if (out.ok) {
      expect(out.entries.map((e) => e.image).sort()).toEqual(listed);
      for (const e of out.entries) expect(GOLDEN_IMAGE_FILE.test(e.image ?? '')).toBe(true);
    }
  });
});
