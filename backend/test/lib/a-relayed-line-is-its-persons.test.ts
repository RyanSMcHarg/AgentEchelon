/**
 * A RELAYED LINE IS ITS PERSON'S (DESIGN-CONNECTOR-PERSON-MESSAGES, the relay gaps; DESIGN-TELEPHONY).
 *
 * What it proves: a text, a call's line or an email reply the classification's relay posts, and a meeting's transcript line, are
 * the attributed person's: the archive keys the row by that person's AppInstanceUser id, offboarding erases it with them, and
 * their export lists it. DENY: a member's own message carrying an imitated marker is attributed to its sender alone, a relay of
 * another classification is not read as this one's, and offboarding one person leaves another person's relayed lines alone.
 */
// A deployment that carries email replies, texts and calls, as synth tells each of its functions (`RELAYED_TRANSPORTS`).
process.env.RELAYED_TRANSPORTS = 'email:turn,sms:turn,call:record';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { attributedPersonOf, isMessageOfPeople, relayedMetadata } from '../../lambda/src/lib/relayed-message';
import { turnMetadata } from '../../lambda/src/lib/meeting-transcriber';
import { transformToMessageRecord } from '../../lambda/src/analytics-aurora/kinesis-archival';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const RELAY = `${APP}/user/ae-transcriber-shared`;
const OTHER_RELAY = `${APP}/user/ae-transcriber-field`;
const ANA = `${APP}/user/ana`;
const BEN = `${APP}/user/ben`;

const relayed = (speaker: string, sender = RELAY) => ({ Sender: { Arn: sender }, Content: 'on my way', Metadata: relayedMetadata(speaker, 'sms') });
const transcript = (speaker: string, sender = RELAY) => ({
  Sender: { Arn: sender }, Content: 'the unit is fixed', Metadata: turnMetadata({ speaker, at: 1000 } as never, 'meeting-1'),
});

describe('the strict readers decide who a relayed line is', () => {
  it('a relayed message and a transcript line are attributed to their speaker', () => {
    expect(attributedPersonOf(relayed('ana'))).toBe('ana');
    expect(attributedPersonOf(transcript('ana'))).toBe('ana');
    expect(attributedPersonOf(relayed('ana'), 'shared')).toBe('ana');
  });

  it('DENY: an imitated marker on a member\'s own message, and another classification\'s relay, attribute nobody', () => {
    expect(attributedPersonOf(relayed('ana', BEN))).toBeNull();
    expect(attributedPersonOf(transcript('ana', BEN))).toBeNull();
    expect(attributedPersonOf(relayed('ana', OTHER_RELAY), 'shared')).toBeNull();
    expect(attributedPersonOf({ Sender: { Arn: RELAY }, Content: 'x', Metadata: '{"relayed":{"speaker":"ana","via":"carrier-pigeon"}}' })).toBeNull();
  });
});

describe('offboarding and the export take a person\'s relayed lines with them', () => {
  const room = [
    { MessageId: 'own', Sender: { Arn: ANA }, Content: 'hello' },
    { MessageId: 'sms', ...relayed('ana') },
    { MessageId: 'line', ...transcript('ana') },
    { MessageId: 'ben-sms', ...relayed('ben') },
    { MessageId: 'ben-imitates', ...relayed('ana', BEN) },
    { MessageId: 'ben-own', Sender: { Arn: BEN }, Content: 'hi' },
  ];

  it('offboarding Ana selects her own message, her relayed text and her transcript line, and nothing of Ben\'s', () => {
    expect(room.filter((m) => isMessageOfPeople(m, new Set([ANA]))).map((m) => m.MessageId)).toEqual(['own', 'sms', 'line']);
  });

  it('DENY: an imitated marker is never Ana\'s: Ben\'s message stays Ben\'s', () => {
    expect(isMessageOfPeople(room[4], new Set([ANA]))).toBe(false);
    expect(isMessageOfPeople(room[4], new Set([BEN]))).toBe(true);
  });

  it('the erasure and the export both select through the one predicate', () => {
    const src = (rel: string) => readFileSync(resolve(__dirname, '../../lambda/src', rel), 'utf8');
    expect(src('lib/offboarding.ts')).toContain('if (!m.MessageId || !isMessageOfPeople(m, senders)) continue;');
    expect(src('lib/person-export.ts')).toContain('.filter((m) => isMessageOfPeople(m, senders))');
  });
});

describe('the archive keys a relayed message by its person', () => {
  const event = (m: { Sender: { Arn: string }; Content: string; Metadata: string }) => ({
    EventType: 'CREATE_CHANNEL_MESSAGE',
    Payload: { MessageId: 'm-1', ChannelArn: `${APP}/channel/visit`, CreatedTimestamp: '2026-11-23T10:00:00.000Z', Persistence: 'PERSISTENT', ...m, Sender: { ...m.Sender, Name: 'x' } },
  });

  it('a relayed text\'s and a transcript line\'s person_id is their speaker', async () => {
    expect((await transformToMessageRecord(event(relayed('ana')) as never))?.person_id).toBe('ana');
    expect((await transformToMessageRecord(event(transcript('ana')) as never))?.person_id).toBe('ana');
  });

  it('DENY: a member\'s message with an imitated marker is keyed by its sender, never by the speaker it names', async () => {
    expect((await transformToMessageRecord(event(relayed('ana', BEN)) as never))?.person_id).toBe('ben');
  });
});
