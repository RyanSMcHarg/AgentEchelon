/**
 * A TEXT OR A CALL'S LOG LIVES ONLY IN ITS CONVERSATION (DESIGN-TELEPHONY section 7; tenet D7).
 *
 * The Amazon Chime SDK channel is the record. Every text, and every entry of a call's log (a leg joined or left, consent, the
 * start and the end, each transcript segment attributed to its leg's AppInstanceUser), is posted into the channel through the
 * one send (`lib/chime/send.ts`), and the archive has it only by following the channel's own stream, as it has every message.
 * A route or a leg is a watched key, an index from a number to (channel, member) that holds no content, written through the
 * conversation store's own helpers (`claimRefWatch`, `putChannelContext`).
 *
 * This pins it before any telephony code exists, so the first file that would keep a text or a log somewhere else fails here:
 *  - no telephony, SMS, call or ingress source writes anything itself: no S3 object, no DynamoDB item, no stream or firehose
 *    record, no SQL insert, and no hand-built channel send. It posts with `sendChannelMessage` or `sendInParts`, and records a
 *    route or a leg through the conversation store's helpers, which are not telephony files;
 *  - no source anywhere writes an object under a telephony family (`sms/`, `calls/`, `call-logs/`, `call-transcripts/`).
 * A transcript or recording file a provider produces may exist only as an attachment of the conversation (classification-keyed)
 * that a channel message references, and is written by the attachment path, never by telephony code.
 *
 * MEETING TRANSCRIPTION IS HELD TO THE SAME RULE (DESIGN-ASSISTANT-MEETINGS C.9.1): a meeting's lines are posted into its
 * transcript conversation by the classification's transcriber, through the one send, and no source writes a line as an object
 * (`segmentKey`). Nothing keeps a transcript in the conversation store's `transcripts/` family: no module builds a key of it,
 * and no stack, expiry rule or signing path names it.
 */
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..', 'lambda', 'src');
const STACKS = path.join(__dirname, '..', 'lib', 'stacks');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sources(full);
    return e.isFile() && /\.(ts|mjs|cjs)$/.test(e.name) && !e.name.endsWith('.d.ts') ? [full] : [];
  });
}

/** A source of telephony, SMS, a call or the webhook ingress, by its path. */
export const TELEPHONY_PATH = /(^|[\\/])[^\\/]*(telephony|twilio|ingress|sms|call-leg|call-log|voice-route)[^\\/]*([\\/]|$)/i;
/** A write a source makes itself: anything but the one channel send and the conversation store's helpers. */
export const OWN_WRITE = /\b(PutObjectCommand|CopyObjectCommand|CreateMultipartUploadCommand|Upload\(|PutCommand|UpdateCommand|PutItemCommand|UpdateItemCommand|BatchWriteCommand|BatchWriteItemCommand|TransactWriteCommand|TransactWriteItemsCommand|PutRecordCommand|PutRecordsCommand|PutRecordBatchCommand|SendChannelMessageCommand|UpdateChannelMessageCommand)\b|\bINSERT\s+INTO\b/;
/** A source that writes a meeting's transcript lines, by its path. */
export const TRANSCRIBER_PATH = /(^|[\\/])meeting-transcriber[^\\/]*$/i;
/** A line of a meeting's transcript written as an object rather than posted. */
export const LINE_AS_OBJECT = /\bKey:\s*segmentKey\(/;
/** A source that builds a key of the conversation store's `transcripts/` family, or names a writer of it. */
export const TRANSCRIPT_FAMILY_USE = /\b(TRANSCRIPTS_FAMILY|transcriptPrefix|conversationTranscriptsPrefix|transcriptKey|segmentsPrefix|segmentKey|writeTranscript|keepSegments)\b|[`'"/]transcripts\//;
/** An S3 key built under a family a text or a call's log would be kept in outside its conversation. */
export const TELEPHONY_FAMILY_KEY = /Key:\s*[`'"](?:sms|calls|call-logs|call-transcripts)\//;

describe('a text or a call\'s log lives only in its conversation', () => {
  const all = sources(SRC);

  it('no telephony, SMS, call or ingress source writes anything but through the one channel send and the store\'s helpers', () => {
    const telephony = all.filter((f) => TELEPHONY_PATH.test(path.relative(SRC, f)));
    const offenders = telephony.filter((f) => OWN_WRITE.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('the telephony sources are held by this guard, and an inbound text is posted through the one send', () => {
    const telephony = all.filter((f) => TELEPHONY_PATH.test(path.relative(SRC, f))).map((f) => path.relative(SRC, f).replace(/\\/g, '/'));
    for (const f of ['lib/telephony/sms-routes.ts', 'lib/telephony/sms-fan-out.ts', 'lib/telephony/sms-receiver-deps.ts', 'lib/telephony/twilio-rest.ts',
      'lib/telephony/twilio-receivers.ts', 'lib/telephony/route-liveness.ts', 'twilio-ingress.ts']) {
      expect(telephony).toContain(f);
    }
    // An inbound text is posted by the relay (`relayed-message.ts`), which posts through the one send and writes nothing else.
    expect(fs.readFileSync(path.join(SRC, 'lib', 'telephony', 'sms-receiver-deps.ts'), 'utf8')).toMatch(/postRelayed\(/);
    const relay = fs.readFileSync(path.join(SRC, 'lib', 'relayed-message.ts'), 'utf8');
    expect(relay).toMatch(/sendChannelMessage\(/);
    expect(OWN_WRITE.test(relay)).toBe(false);
    // An outbound text is the copy of a channel message on another transport: the fan-out posts and keeps nothing.
    expect(fs.readFileSync(path.join(SRC, 'lib', 'telephony', 'sms-fan-out.ts'), 'utf8')).not.toMatch(/sendChannelMessage\(|putChannelContext\(/);
  });

  it('no source writes an object under a telephony family', () => {
    const offenders = all.filter((f) => TELEPHONY_FAMILY_KEY.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('a meeting\'s transcript lines are posted through the one send by the transcriber, and no source writes a line as an object', () => {
    const writers = all.filter((f) => TRANSCRIBER_PATH.test(path.relative(SRC, f)));
    expect(writers.map((f) => path.basename(f)).sort()).toEqual(['meeting-transcriber-function.ts', 'meeting-transcriber.ts']);
    expect(writers.filter((f) => OWN_WRITE.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f))).toEqual([]);
    expect(fs.readFileSync(path.join(SRC, 'meeting-transcriber-function.ts'), 'utf8')).toMatch(/sendChannelMessage\(/);
    expect(all.filter((f) => LINE_AS_OBJECT.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f))).toEqual([]);
    expect(LINE_AS_OBJECT.test('Bucket: b, Key: segmentKey(c, id, m, s),')).toBe(true);
  });

  it("no source keeps a meeting's transcript as an object: no module, stack or signing path names the `transcripts/` family", () => {
    const read = (f: string) => fs.readFileSync(f, 'utf8');
    expect(all.filter((f) => TRANSCRIPT_FAMILY_USE.test(read(f))).map((f) => path.relative(SRC, f).replace(/\\/g, '/'))).toEqual([]);
    expect(sources(STACKS).filter((f) => TRANSCRIPT_FAMILY_USE.test(read(f))).map((f) => path.basename(f))).toEqual([]);
    // The presigner signs a meeting's recording alone; it parses no transcript key.
    const presigner = read(path.join(SRC, '..', 'presigned-url', 'index.js'));
    expect(presigner).not.toMatch(/parseTranscriptKey|TRANSCRIPTS_FAMILY/);
    expect(TRANSCRIPT_FAMILY_USE.test(presigner.replace(/^\s*\/\/.*$/gm, ''))).toBe(false);
  });

  it('the guard matches the shapes it claims to', () => {
    expect(TRANSCRIPT_FAMILY_USE.test('Key: transcriptKey(c, id, m)')).toBe(true);
    expect(TRANSCRIPT_FAMILY_USE.test('resources: [`${bucket}/transcripts/*`]')).toBe(true);
    expect(TRANSCRIPT_FAMILY_USE.test('readTranscriptLine(m, classification)')).toBe(false);
    for (const p of ['twilio-ingress.ts', 'lib/telephony/legs.ts', 'lib/sms-route.ts', 'connectors/twilio.ts', 'lib/call-log.ts']) expect(TELEPHONY_PATH.test(p)).toBe(true);
    for (const p of ['lib/meeting-transcription.ts', 'router-agent-handler.ts', 'lib/chime/send.ts']) expect(TELEPHONY_PATH.test(p)).toBe(false);
    expect(OWN_WRITE.test('await s3.send(new PutObjectCommand({ Bucket, Key }))')).toBe(true);
    expect(OWN_WRITE.test('await doc.send(new PutCommand({ TableName, Item }))')).toBe(true);
    expect(OWN_WRITE.test('await messaging.send(new SendChannelMessageCommand(input))')).toBe(true);
    expect(OWN_WRITE.test("await client.query('INSERT INTO sms_messages (body) VALUES ($1)')")).toBe(true);
    expect(OWN_WRITE.test('await sendChannelMessage(messaging, { ChannelArn, Content, ChimeBearer })')).toBe(false);
    expect(OWN_WRITE.test("await claimRefWatch(refWatchKey(classification, 'sms-route', id), watch, released)")).toBe(false);
    expect(TELEPHONY_FAMILY_KEY.test('Key: `call-logs/${channelId}/${callId}.json`')).toBe(true);
    expect(TELEPHONY_FAMILY_KEY.test('Key: `attachments/${classification}/${channelId}/${personId}/rec.mp3`')).toBe(false);
  });
});
