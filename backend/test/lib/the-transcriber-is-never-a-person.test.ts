/**
 * A CLASSIFICATION'S TRANSCRIBER IS NEVER A PERSON (DESIGN-ASSISTANT-MEETINGS C.9.1). It is an AppInstanceUser the platform
 * holds to post a meeting's lines, so wherever a person is counted, listed or keyed it is left out:
 *  - the one ARN parse: no person id, no person of the app instance, its own principal kind;
 *  - a roster: a member of kind `transcriber`, never `person`, and no member a turn speaks to or counts;
 *  - the principal taxonomy the archive and the membership audit read;
 *  - a notification: a transcript line notifies nobody;
 *  - person-joined: the transcriber joining names nobody;
 *  - the join recap and the event person a workflow reads take a person alone.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ListChannelMembershipsCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { isPersonArn, isPersonOf, personIdFromArn, principalFromArn, rosterOf } from '../../lambda/src/lib/person-arn';
import { classifyPrincipal } from '../../lambda/src/lib/principal-role';
import { resolveChannelSize } from '../../lambda/src/lib/channel-size';
import { decideNotify } from '../../lambda/src/lib/notify-on-delivery';
import { personJoinedThroughRouter } from '../../lambda/src/lib/say-through-router';
import { transcriberArnFor, transcriberClassificationOf } from '../../lambda/src/lib/meeting-transcriber';
import { routerSource } from '../helpers/router-source';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai';
const TRANSCRIBER = transcriberArnFor(APP, 'premium');
const PERSON = `${APP}/user/0190f5c2-7b3a-7c11-9d2e-5a6b7c8d9e0f`;
const ASSISTANT = `${APP}/bot/advisor`;
const SRC = path.join(__dirname, '..', '..', 'lambda', 'src');

describe('the one ARN parse', () => {
  it('gives the transcriber no person id, makes it no person of the app instance, and names its own kind', () => {
    expect(personIdFromArn(TRANSCRIBER)).toBeNull();
    expect(isPersonArn(TRANSCRIBER)).toBe(false);
    expect(isPersonOf(TRANSCRIBER, APP)).toBe(false);
    expect(principalFromArn(TRANSCRIBER)).toEqual({ kind: 'transcriber', id: 'ae-transcriber-premium' });
    // It is still read as its classification's transcriber.
    expect(transcriberClassificationOf(TRANSCRIBER)).toBe('premium');
    // A person is still a person.
    expect(personIdFromArn(PERSON)).toBe('0190f5c2-7b3a-7c11-9d2e-5a6b7c8d9e0f');
    expect(isPersonOf(PERSON, APP)).toBe(true);
  });

  it('is never a person in the principal taxonomy', () => {
    expect(classifyPrincipal(TRANSCRIBER, 'ae-admin')).toEqual({ kind: 'transcriber', sub: null });
    expect(classifyPrincipal(PERSON, 'ae-admin').kind).toBe('user');
  });
});

describe('a roster', () => {
  const page = [{ Member: { Arn: PERSON, Name: 'Ana Ruiz' } }, { Member: { Arn: ASSISTANT, Name: 'Advisor' } }, { Member: { Arn: TRANSCRIBER, Name: 'Transcript' } }];

  it('lists the transcriber as its own kind, never as a person', () => {
    expect(rosterOf(page).filter((m) => m.kind === 'person').map((m) => m.arn)).toEqual([PERSON]);
    expect(rosterOf(page).find((m) => m.arn === TRANSCRIBER)?.kind).toBe('transcriber');
  });

  it('DENY: a turn neither speaks to nor counts the transcriber', async () => {
    const client = { send: async (c: unknown) => (c instanceof ListChannelMembershipsCommand ? { ChannelMemberships: page } : {}) };
    const size = await resolveChannelSize(client as never, `${APP}/channel/trn-1`, ASSISTANT);
    expect((size.members ?? []).map((m) => m.arn)).toEqual([PERSON, ASSISTANT]);
  });
});

describe('a transcript line', () => {
  it('DENY: notifies nobody, whatever its words address', () => {
    const decision = decideNotify({
      EventType: 'CREATE_CHANNEL_MESSAGE',
      Payload: { ChannelArn: `${APP}/channel/trn-1`, MessageId: 'm1', Sender: { Arn: TRANSCRIBER }, Content: '@all we ship Friday', Metadata: '{"transcript":{"speaker":"u","meetingId":"m","at":1}}' },
    } as never);
    expect(decision).toEqual({ notify: false, reason: 'transcript-line' });
  });
});

describe('person-joined and the person an event names', () => {
  it('DENY: the transcriber joining names nobody, and no router is asked', async () => {
    const joined = await personJoinedThroughRouter('premium', `${APP}/channel/trn-1`, [TRANSCRIBER]);
    expect([...joined]).toEqual([]);
  });

  it('the join recap and the event person a workflow reads take a person alone', () => {
    const router = routerSource();
    expect(router).toContain("if (!channelArn || !isPersonArn(memberArn)) return 'the recap names no conversation or no person';");
    expect(router).toContain("const person = (v: unknown) => (typeof v === 'string' && isPersonArn(v) ? v : undefined);");
    expect(fs.readFileSync(path.join(SRC, 'lib', 'event-workflow.ts'), 'utf8')).toContain('.filter((p) => isPersonArn(p) && people.has(p));');
    expect(fs.readFileSync(path.join(SRC, 'lib', 'meeting-admission.ts'), 'utf8')).toContain('.filter((arn) => isPersonArn(arn) && !skip.includes(arn));');
  });
});
